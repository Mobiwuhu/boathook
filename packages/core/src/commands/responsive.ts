import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright";
import { artifactDirectory } from "../artifacts/store.ts";
import type { Response } from "../ipc/protocol.ts";
import { jsonResponse } from "../ipc/result.ts";
import { browserTimeout } from "../runtime/timeout.ts";
import { resolveViewport } from "./viewport.ts";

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

export function parseBreakpoints(raw?: string): Breakpoint[] {
	if (raw === undefined) return DEFAULT_BREAKPOINTS;
	const seen = new Set<string>();
	return raw.split(",").map((part) => {
		const { width, height } = resolveViewport({ size: part.trim() });
		const name = `${width}x${height}`;
		if (seen.has(name)) throw new Error(`Duplicate breakpoint: ${name}.`);
		seen.add(name);
		return { name, width, height };
	});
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
	options: {
		url: string;
		breakpoints: Breakpoint[];
		out?: string;
		json?: boolean;
		deadline?: number;
	},
): Promise<Response> {
	const { url, breakpoints, out, json, deadline } = options;
	const outDir = out ?? artifactDirectory("responsive");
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

			const response = await page.goto(url, {
				waitUntil: "domcontentloaded",
				timeout: browserTimeout(deadline),
			});
			if (response && !response.ok())
				throw new Error(`HTTP ${response.status()} from ${response.url()}.`);
			mkdirSync(outDir, { recursive: true });

			const screenshotPath = join(
				outDir,
				`responsive-${timestamp}-${bp.name}.png`,
			);
			await page.screenshot({
				path: screenshotPath,
				fullPage: true,
				timeout: browserTimeout(deadline),
			});

			results.push({
				name: bp.name,
				width: bp.width,
				height: bp.height,
				path: screenshotPath,
			});
		}

		if (json) {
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
