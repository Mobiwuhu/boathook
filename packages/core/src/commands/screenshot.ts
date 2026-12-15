import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { CommandAttachment } from "@boathook/plugin-sdk";
import type { Locator } from "playwright";
import {
	applyArtifactRetention,
	artifactDirectory,
	defaultArtifactPath,
	SCREENSHOT_ARTIFACT_KIND,
} from "../artifacts/store.ts";
import { compareScreenshots } from "../artifacts/visual-diff.ts";
import type { PageEnvironment } from "../browser/environment.ts";
import { resolveLocator } from "../browser/refs.ts";
import type { DocumentRoot } from "../browser/tabs.ts";
import type { Response } from "../ipc/protocol.ts";
import { jsonResponse } from "../ipc/result.ts";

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
	{
		capture: take,
		target,
	}: Pick<PageEnvironment, "capture"> & { target: () => DocumentRoot },
	args: string[],
	options?: {
		defaultDir?: string;
		tabId?: string;
		json?: boolean;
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
		let locator: Locator | undefined;
		if (parsed.selector) {
			const match = resolveLocator(target(), parsed.selector);
			if ("error" in match) return { ok: false, error: match.error };
			locator = match.locator;
			const count = await locator.count();
			if (count === 0)
				throw new Error(`No element matching selector: ${parsed.selector}`);
			if (count > 1)
				throw new Error(
					`Screenshot selector matched ${count} elements. Use a unique selector or snapshot ref.`,
				);
		}
		// Ensure parent directory exists
		mkdirSync(dirname(outPath), { recursive: true });

		const capture = await take({
			path: outPath,
			viewport: parsed.viewport,
			locator,
		});
		const screenshotData = capture.truncated
			? `Page too tall for full-page screenshot. Captured viewport only.\n${outPath}`
			: outPath;
		function success(text: string): Response {
			const result = options?.json
				? jsonResponse({ text, tabId: options.tabId, ...capture })
				: { ok: true as const, data: text };
			return { ...result, attachments };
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
				return success(lines.join("\n"));
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				return {
					ok: false,
					error: `Screenshot saved to ${outPath}, but diff failed: ${message}`,
					attachments,
				};
			}
		}

		return success(screenshotData);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return {
			ok: false,
			error: message,
			...(attachments.length && { attachments }),
		};
	}
}
