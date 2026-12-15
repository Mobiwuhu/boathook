import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright";
import { artifactDirectory } from "../artifacts/store.ts";
import type { Response } from "../ipc/protocol.ts";
import { jsonResponse } from "../ipc/result.ts";
import { flagValue } from "./flags.ts";

type Breakpoint = {
	name: string;
	width: number;
	height: number;
};

const DEFAULT_BREAKPOINTS: Breakpoint[] = [
	{ name: "mobile", width: 375, height: 667 },
	{ name: "tablet", width: 768, height: 1024 },
	{ name: "desktop", width: 1440, height: 900 },
	{ name: "wide", width: 1920, height: 1080 },
];

export function parseBreakpoints(args: string[]): Breakpoint[] | null {
	const raw = flagValue(args, "--breakpoints");
	if (raw === undefined) return null;
	const breakpoints: Breakpoint[] = [];

	for (const part of raw.split(",")) {
		const trimmed = part.trim();
		const [, width, height] = trimmed.match(/^(\d+)x(\d+)$/) ?? [];
		if (width && height) {
			breakpoints.push({
				name: `${width}x${height}`,
				width: Number.parseInt(width, 10),
				height: Number.parseInt(height, 10),
			});
		}
	}

	return breakpoints.length > 0 ? breakpoints : null;
}

function parseOutputDir(args: string[]): string | null {
	return flagValue(args, "--out") ?? null;
}

function parseUrl(args: string[]): string | null {
	return flagValue(args, "--url") ?? null;
}

export function formatResponsiveResults(
	results: { name: string; width: number; height: number; path: string }[],
): string {
	const lines: string[] = [];

	lines.push(`Responsive Screenshots: ${results.length} breakpoints captured`);
	lines.push("");

	const maxName = Math.max(...results.map((r) => r.name.length), 0);

	for (const r of results) {
		lines.push(
			`  ${r.name.padEnd(maxName)}  ${r.width}x${r.height}  ${r.path}`,
		);
	}

	return lines.join("\n");
}

export async function handleResponsive(
	page: Page,
	args: string[],
	options: { url: string; json?: boolean },
): Promise<Response> {
	const jsonOutput = options.json ?? false;
	const breakpoints = parseBreakpoints(args) ?? DEFAULT_BREAKPOINTS;
	const outDir = parseOutputDir(args) ?? artifactDirectory("responsive");
	const targetUrl = parseUrl(args) ?? options.url;

	mkdirSync(outDir, { recursive: true });
	const timestamp = Date.now();

	const results: {
		name: string;
		width: number;
		height: number;
		path: string;
	}[] = [];

	try {
		for (const bp of breakpoints) {
			await page.setViewportSize({ width: bp.width, height: bp.height });

			await page.goto(targetUrl, {
				waitUntil: "domcontentloaded",
				timeout: 30_000,
			});

			const screenshotPath = join(
				outDir,
				`responsive-${timestamp}-${bp.name}.png`,
			);
			await page.screenshot({ path: screenshotPath, fullPage: true });

			results.push({
				name: bp.name,
				width: bp.width,
				height: bp.height,
				path: screenshotPath,
			});
		}

		if (jsonOutput) {
			return jsonResponse({ breakpoints: results });
		}

		return { ok: true, data: formatResponsiveResults(results) };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return {
			ok: false,
			error: `Responsive screenshot capture failed: ${message}`,
		};
	}
}
