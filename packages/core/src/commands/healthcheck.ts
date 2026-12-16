import { mkdirSync } from "node:fs";
import { RingBuffer } from "@boathook/plugin-sdk/utilities";
import { z } from "incur";
import type { Page } from "playwright";
import { artifactDirectory, defaultArtifactPath } from "../artifacts/store.ts";
import {
	attachCDPConsoleCapture,
	type ConsoleEntry,
} from "../browser/cdp-console.ts";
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

type HealthcheckBrowser =
	| { page: Page; consoleBuffer?: RingBuffer<ConsoleEntry> }
	| { withScratchPage: <T>(run: (page: Page) => Promise<T>) => Promise<T> };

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

	return defaultArtifactPath(dir, `healthcheck-${slugify(pageName)}`, "png");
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
	options: z.output<typeof healthcheckOptions>,
	browser: HealthcheckBrowser,
	signal?: AbortSignal,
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
		concurrency = 5,
		reporter,
		webhook: [webhook] = [],
	} = options;
	const vars = Object.fromEntries(options.var ?? []);
	const startTime = Date.now();
	const results: PageResult[] = [];

	/**
	 * Check a single page — used by both sequential and parallel modes.
	 */
	async function checkPage(
		checkPageInstance: Page,
		pageConfig: HealthcheckPage,
	): Promise<PageResult> {
		signal?.throwIfAborted();
		const shouldScreenshot = screenshots && pageConfig.screenshot !== false;

		const result: PageResult = {
			name: pageConfig.name ?? pageConfig.url,
			url: pageConfig.url,
			passed: true,
			consoleErrors: [],
			consoleWarnings: [],
			assertionResults: [],
		};

		// Navigate
		try {
			result.url = interpolateVars(pageConfig.url, vars, (key) => {
				throw new Error(`Missing healthcheck variable '${key}'.`);
			});
			result.name =
				pageConfig.name ?? result.url.replace(/^https?:\/\/[^/]+/, "");
			const response = await checkPageInstance.goto(result.url, {
				waitUntil: "domcontentloaded",
				timeout: 30_000,
			});
			if (response && response.status() >= 400) {
				result.passed = false;
				result.error = `HTTP ${response.status()}`;
			}
		} catch (err) {
			signal?.throwIfAborted();
			const message = err instanceof Error ? err.message : String(err);
			result.passed = false;
			result.error = `Navigation failed: ${message}`;
			return result;
		}

		// Screenshot
		if (shouldScreenshot) {
			try {
				const screenshotPath = generateHealthcheckScreenshotPath(result.name);
				await checkPageInstance.screenshot({
					path: screenshotPath,
					fullPage: true,
				});
				result.screenshotPath = screenshotPath;
			} catch (error) {
				signal?.throwIfAborted();
				const message = error instanceof Error ? error.message : String(error);
				result.passed = false;
				result.error = [result.error, `Screenshot failed: ${message}`]
					.filter(Boolean)
					.join("\n");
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

	async function checkWithConsole(
		page: Page,
		pageConfig: HealthcheckPage,
		buffer?: RingBuffer<ConsoleEntry>,
	): Promise<PageResult> {
		buffer?.drain();
		const result = await checkPage(page, pageConfig);
		if (!buffer) return result;

		await Bun.sleep(200);
		signal?.throwIfAborted();
		const entries = buffer.drain(
			(entry) => entry.level === (pageConfig.console ?? "error"),
		);
		if (entries.length && pageConfig.console !== undefined)
			result.passed = false;
		if (pageConfig.console === "error") result.consoleErrors = entries;
		else result.consoleWarnings = entries;
		return result;
	}

	if ("withScratchPage" in browser) {
		for (let offset = 0; offset < pages.length; offset += concurrency) {
			signal?.throwIfAborted();
			const batch = pages.slice(offset, offset + concurrency);
			const checked = await Promise.allSettled(
				batch.map((config) =>
					browser.withScratchPage(async (page) => {
						const buffer = new RingBuffer<ConsoleEntry>();
						const client = await page.context().newCDPSession(page);
						try {
							await attachCDPConsoleCapture(client, buffer);
							return await checkWithConsole(page, config, buffer);
						} finally {
							await client.detach();
						}
					}),
				),
			);
			for (const result of checked) {
				if (result.status === "rejected") throw result.reason;
				results.push(result.value);
			}
		}
	} else {
		const { page, consoleBuffer } = browser;
		for (const pageConfig of pages)
			results.push(await checkWithConsole(page, pageConfig, consoleBuffer));
	}
	signal?.throwIfAborted();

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

	const screenshotsToReport = results.flatMap(({ screenshotPath }) =>
		screenshotPath ? [screenshotPath] : [],
	);
	const report = formatHealthcheckReport(results, screenshotsToReport);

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
