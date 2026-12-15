import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { CommandAttachment } from "@boathook/plugin-sdk";
import type { Page } from "playwright";
import {
	applyArtifactRetention,
	artifactDirectory,
	defaultArtifactPath,
	SCREENSHOT_ARTIFACT_KIND,
} from "../artifacts/store.ts";
import { compareScreenshots } from "../artifacts/visual-diff.ts";
import type { Response } from "../ipc/protocol.ts";

const MAX_HEIGHT = 16_384;

function parseArgs(args: string[]): {
	path?: string;
	viewport: boolean;
	selector?: string;
	diff?: string;
	threshold?: number;
	error?: string;
} {
	let path: string | undefined;
	let viewport = false;
	let selector: string | undefined;
	let diff: string | undefined;
	let threshold: number | undefined;

	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === undefined) continue;
		if (arg === "--viewport") {
			viewport = true;
		} else if (arg === "--selector") {
			const next = args[i + 1];
			if (!next || next.startsWith("--")) {
				return { viewport, error: "Missing value for --selector." };
			}
			selector = next;
			i++;
		} else if (arg === "--diff") {
			const next = args[i + 1];
			if (!next || next.startsWith("--")) {
				return { viewport, error: "Missing value for --diff." };
			}
			diff = next;
			i++;
		} else if (arg === "--threshold") {
			const next = args[i + 1];
			if (!next || next.startsWith("--")) {
				return { viewport, error: "Missing value for --threshold." };
			}
			if (!/^\d+$/.test(next)) {
				return {
					viewport,
					error: "--threshold must be an integer between 0 and 255.",
				};
			}
			const val = Number(next);
			if (val > 255) {
				return {
					viewport,
					error: "--threshold must be an integer between 0 and 255.",
				};
			}
			threshold = val;
			i++;
		} else if (
			arg === "--out" &&
			args[i + 1] &&
			!args[i + 1]?.startsWith("--")
		) {
			path = args[++i];
		} else
			return { viewport, error: "Expected --out PATH or a screenshot option." };
	}
	if (viewport && selector) {
		return {
			viewport,
			error: "--viewport and --selector are mutually exclusive.",
		};
	}

	return { path, viewport, selector, diff, threshold };
}

export async function handleScreenshot(
	page: Page,
	args: string[],
	options?: {
		defaultDir?: string;
		retention?: string;
	},
): Promise<Response> {
	const parsed = parseArgs(args);

	if (parsed.error) {
		return { ok: false, error: parsed.error };
	}

	const directory = options?.defaultDir ?? artifactDirectory("screenshots");
	const outPath =
		parsed.path ?? defaultArtifactPath(directory, "screenshot", "png");
	const attachments: CommandAttachment[] = [];

	try {
		// Ensure parent directory exists
		mkdirSync(dirname(outPath), { recursive: true });

		let screenshotData = outPath;

		if (parsed.selector) {
			const locator = page.locator(parsed.selector);
			const count = await locator.count();
			if (count === 0) {
				return {
					ok: false,
					error: `No element matching selector: ${parsed.selector}`,
				};
			}
			await locator.first().screenshot({ path: outPath, timeout: 10_000 });
		} else if (parsed.viewport) {
			await page.screenshot({ path: outPath, fullPage: false });
		} else {
			// Full-page: check height cap
			const pageHeight = await page.evaluate(
				() => document.documentElement.scrollHeight,
			);

			if (pageHeight > MAX_HEIGHT) {
				await page.screenshot({ path: outPath, fullPage: false });
				screenshotData = `Page too tall for full-page screenshot (>${MAX_HEIGHT}px). Captured viewport only.\n${outPath}`;
			} else {
				await page.screenshot({ path: outPath, fullPage: true });
			}
		}

		attachments.push({
			name: "Screenshot",
			path: resolve(outPath),
			contentType: Bun.file(outPath).type,
		});
		applyArtifactRetention(
			directory,
			SCREENSHOT_ARTIFACT_KIND,
			options?.retention,
		);

		// Visual diff comparison
		if (parsed.diff) {
			try {
				const result = compareScreenshots(
					outPath,
					parsed.diff,
					parsed.threshold ?? 10,
				);
				const lines = [
					outPath,
					"",
					`Similarity: ${result.similarity}%`,
					`Different pixels: ${result.diffPixels}/${result.totalPixels}`,
				];
				if (result.dimensionMismatch) {
					lines.push("Warning: images have different dimensions");
				}
				if (result.diffImagePath) {
					lines.push(`Diff image: ${result.diffImagePath}`);
					attachments.push({
						name: "Screenshot diff",
						path: resolve(result.diffImagePath),
						contentType: "image/png",
					});
				}
				return { ok: true, data: lines.join("\n"), attachments };
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				return {
					ok: false,
					error: `Screenshot saved to ${outPath}, but diff failed: ${message}`,
					attachments,
				};
			}
		}

		return { ok: true, data: screenshotData, attachments };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return {
			ok: false,
			error: message,
			...(attachments.length && { attachments }),
		};
	}
}
