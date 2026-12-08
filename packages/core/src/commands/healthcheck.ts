import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { RingBuffer } from "@boathook/plugin-sdk/utilities";
import { z } from "incur";
import type { BrowserContext, Page } from "playwright";
import { artifactDirectory } from "../artifacts/store.ts";
import type { ConsoleEntry } from "../browser/cdp-console.ts";
import type { NetworkEntry } from "../browser/tabs.ts";
import type {
	AssertCondition,
	CommandConfig,
	HealthcheckPage,
} from "../config/schema.ts";
import {
	formatHealthcheckJson,
	formatHealthcheckJUnit,
	formatHealthcheckMarkdown,
} from "../flows/reporters.ts";
import { interpolateVars } from "../flows/variables.ts";
import {
	formatHealthcheckWebhookPayload,
	sendWebhook,
} from "../flows/webhook.ts";
import type { Response } from "../ipc/protocol.ts";
import { jsonResponse } from "../ipc/result.ts";
import { evaluateAssertCondition } from "./assert.ts";
import { formatConsoleEntries } from "./console.ts";

export type HealthcheckDeps = {
	consoleBuffer: RingBuffer<ConsoleEntry>;
	networkBuffer: RingBuffer<NetworkEntry>;
	newScratchPage?: () => Promise<Page>;
};

const keyValue = z
	.string()
	.regex(/^[^=]+=/, "Expected key=value.")
	.transform((entry) => {
		const separator = entry.indexOf("=");
		return [entry.slice(0, separator), entry.slice(separator + 1)] as const;
	});

const concurrencyError = {
	error: "--concurrency requires a positive integer.",
};

export const healthcheckOptions = z
	.object({
		var: z.array(keyValue).optional(),
		screenshots: z.boolean().optional(),
		parallel: z.boolean().optional(),
		concurrency: z.coerce
			.number(concurrencyError)
			.int(concurrencyError)
			.positive(concurrencyError)
			.optional(),
		reporter: z.enum(["junit", "json", "markdown"]).optional(),
		junitProperty: z.array(keyValue).optional(),
		webhook: z.array(z.url()).optional(),
	})
	.refine(
		({ junitProperty, reporter }) => !junitProperty || reporter === "junit",
		"--junit-property requires --reporter junit.",
	)
	.refine(
		({ concurrency, parallel }) => concurrency === undefined || parallel,
		"--concurrency requires --parallel.",
	);

function slugify(name: string): string {
	return name
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-|-$/g, "");
}

function generateHealthcheckScreenshotPath(pageName: string): string {
	const dir = artifactDirectory("screenshots");
	mkdirSync(dir, { recursive: true });

	const now = new Date();
	const pad = (n: number, len = 2) => String(n).padStart(len, "0");
	const timestamp = [
		now.getFullYear(),
		pad(now.getMonth() + 1),
		pad(now.getDate()),
		"-",
		pad(now.getHours()),
		pad(now.getMinutes()),
		pad(now.getSeconds()),
		"-",
		pad(now.getMilliseconds(), 3),
	].join("");

	const slug = slugify(pageName);
	return join(dir, `healthcheck-${slug}-${timestamp}.png`);
}

type PageResult = {
	name: string;
	url: string;
	passed: boolean;
	screenshotPath?: string;
	consoleErrors: ConsoleEntry[];
	consoleWarnings: ConsoleEntry[];
	assertionResults: { label: string; passed: boolean; reason?: string }[];
	error?: string;
};

export async function handleHealthcheck(
	config: CommandConfig | null,
	page: Page,
	options: z.output<typeof healthcheckOptions>,
	deps: HealthcheckDeps | null,
	context?: BrowserContext,
): Promise<Response> {
	if (!config) {
		return {
			ok: false,
			error:
				"No session configuration loaded. Start the session with JSON containing healthcheck pages.",
		};
	}

	const pages = config.healthcheck?.pages;
	if (!pages?.length) {
		return {
			ok: false,
			error: "No healthcheck pages defined in the session configuration.",
		};
	}

	const {
		screenshots = true,
		parallel,
		concurrency = 5,
		reporter,
		webhook: [webhook] = [],
	} = options;
	const vars = Object.fromEntries(options.var ?? []);
	const startTime = Date.now();
	const results: PageResult[] = [];
	const allScreenshots: string[] = [];

	/**
	 * Check a single page — used by both sequential and parallel modes.
	 */
	async function checkPage(
		checkPageInstance: Page,
		pageConfig: HealthcheckPage,
	): Promise<PageResult> {
		const url = interpolateVars(pageConfig.url, vars);
		const name = pageConfig.name ?? url.replace(/^https?:\/\/[^/]+/, "");
		const shouldScreenshot = screenshots && pageConfig.screenshot !== false;

		const result: PageResult = {
			name,
			url,
			passed: true,
			consoleErrors: [],
			consoleWarnings: [],
			assertionResults: [],
		};

		// Navigate
		try {
			await checkPageInstance.goto(url, {
				waitUntil: "domcontentloaded",
				timeout: 30_000,
			});
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			result.passed = false;
			result.error = `Navigation failed: ${message}`;
			return result;
		}

		// Screenshot
		if (shouldScreenshot) {
			try {
				const screenshotPath = generateHealthcheckScreenshotPath(name);
				await checkPageInstance.screenshot({
					path: screenshotPath,
					fullPage: true,
				});
				result.screenshotPath = screenshotPath;
			} catch {
				// Screenshot failure doesn't fail the page
			}
		}

		// Run assertions
		if (pageConfig.assertions) {
			for (const condition of pageConfig.assertions) {
				const assertResult = await evaluateAssertCondition(
					checkPageInstance,
					condition,
				);
				const label = formatAssertLabel(condition);
				result.assertionResults.push({
					label,
					passed: assertResult.passed,
					reason: assertResult.passed ? undefined : assertResult.reason,
				});
				if (!assertResult.passed) {
					result.passed = false;
				}
			}
		}

		return result;
	}

	if (parallel && context) {
		// Parallel mode: check pages concurrently using separate pages
		const chunks: (typeof pages)[] = [];
		for (let i = 0; i < pages.length; i += concurrency) {
			chunks.push(pages.slice(i, i + concurrency));
		}

		for (const chunk of chunks) {
			const parallelPages: Array<{ page: Page; config: HealthcheckPage }> = [];
			try {
				// Create a new page for each item in the chunk
				for (const config of chunk) {
					const page = await (deps?.newScratchPage?.() ?? context.newPage());
					parallelPages.push({ page, config });
				}

				const chunkResults = await Promise.all(
					parallelPages.map(({ page, config }) => checkPage(page, config)),
				);

				for (const result of chunkResults) {
					results.push(result);
					if (result.screenshotPath) {
						allScreenshots.push(result.screenshotPath);
					}
				}
			} finally {
				// Close the temporary pages
				for (const { page } of parallelPages) {
					try {
						await page.close();
					} catch {
						// Ignore close errors
					}
				}
			}
		}
	} else {
		// Sequential mode (original behavior)
		for (const pageConfig of pages) {
			// Drain console buffer before navigation
			if (deps) {
				deps.consoleBuffer.drain();
			}

			const result = await checkPage(page, pageConfig);

			// Check console (only works in sequential mode with shared buffer)
			if (deps) {
				const consoleLevel = pageConfig.console ?? "error";
				await new Promise((resolve) => setTimeout(resolve, 200));
				const entries = deps.consoleBuffer.drain(
					(entry) => entry.level === consoleLevel,
				);
				if (entries.length > 0) {
					if (pageConfig.console !== undefined) {
						// Explicitly configured: fail the page
						if (pageConfig.console === "error") {
							result.consoleErrors = entries;
						} else {
							result.consoleWarnings = entries;
						}
						result.passed = false;
					} else {
						// Not configured: report as warnings, don't fail
						result.consoleWarnings = entries;
					}
				}
			}

			results.push(result);
			if (result.screenshotPath) {
				allScreenshots.push(result.screenshotPath);
			}
		}
	}

	const passedCount = results.filter((r) => r.passed).length;
	const totalCount = results.length;
	const allPassed = passedCount === totalCount;
	const durationMs = Date.now() - startTime;

	// Fire webhook notification (non-blocking)
	if (webhook) {
		const payload = formatHealthcheckWebhookPayload(results, durationMs);
		sendWebhook(webhook, payload);
	}

	if (reporter === "junit") {
		const junit = formatHealthcheckJUnit(results, durationMs, {
			suiteProperties:
				options.junitProperty && Object.fromEntries(options.junitProperty),
		});
		return allPassed ? { ok: true, data: junit } : { ok: false, error: junit };
	}
	if (reporter === "json") {
		const json = formatHealthcheckJson(results, durationMs);
		return allPassed
			? jsonResponse(json)
			: { ok: false, error: JSON.stringify(json) };
	}
	if (reporter === "markdown") {
		const md = formatHealthcheckMarkdown(results, durationMs);
		return allPassed ? { ok: true, data: md } : { ok: false, error: md };
	}

	const report = formatHealthcheckReport(results, allScreenshots);

	if (allPassed) {
		return { ok: true, data: report };
	}
	return { ok: false, error: report };
}

function formatAssertLabel(condition: AssertCondition): string {
	if ("visible" in condition) return `visible "${condition.visible}"`;
	if ("notVisible" in condition) return `notVisible "${condition.notVisible}"`;
	if ("textContains" in condition)
		return `textContains "${condition.textContains}"`;
	if ("textNotContains" in condition)
		return `textNotContains "${condition.textNotContains}"`;
	if ("urlContains" in condition)
		return `urlContains "${condition.urlContains}"`;
	if ("urlPattern" in condition) return `urlPattern "${condition.urlPattern}"`;
	if ("elementText" in condition)
		return `elementText "${condition.elementText.selector}"`;
	if ("elementCount" in condition)
		return `elementCount "${condition.elementCount.selector}"`;
	return "unknown";
}

function formatHealthcheckReport(
	results: PageResult[],
	screenshots: string[],
): string {
	const passedCount = results.filter((r) => r.passed).length;
	const totalCount = results.length;
	const lines: string[] = [];

	lines.push(`Healthcheck: ${passedCount}/${totalCount} pages passed`);
	lines.push("");

	for (const result of results) {
		const mark = result.passed ? "✓" : "✗";
		lines.push(`  ${mark} ${result.name} (${result.url})`);

		if (result.error) {
			lines.push(`    ${result.error}`);
		}

		if (result.screenshotPath) {
			lines.push(`    Screenshot: ${result.screenshotPath}`);
		}

		if (result.assertionResults.length > 0) {
			const assertPassed = result.assertionResults.filter(
				(a) => a.passed,
			).length;
			lines.push(
				`    Assertions: ${assertPassed}/${result.assertionResults.length} passed`,
			);
			for (const ar of result.assertionResults) {
				if (!ar.passed && ar.reason) {
					lines.push(`      ✗ ${ar.label}: ${ar.reason}`);
				}
			}
		}

		if (result.consoleErrors.length > 0) {
			lines.push("    Console errors:");
			const formatted = formatConsoleEntries(result.consoleErrors);
			for (const line of formatted.split("\n")) {
				lines.push(`      ${line}`);
			}
		} else if (result.consoleWarnings.length > 0) {
			lines.push("    Console warnings:");
			const formatted = formatConsoleEntries(result.consoleWarnings);
			for (const line of formatted.split("\n")) {
				lines.push(`      ${line}`);
			}
		} else if (!result.error) {
			lines.push("    Console: clean");
		}
	}

	if (screenshots.length > 0) {
		lines.push("");
		lines.push("Screenshots:");
		for (const result of results) {
			if (result.screenshotPath) {
				lines.push(`  ${result.name}: ${result.screenshotPath}`);
			}
		}
	}

	return lines.join("\n");
}
