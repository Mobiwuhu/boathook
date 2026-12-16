import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "incur";
import type { Page } from "playwright";
import { compareScreenshots } from "../artifacts/visual-diff.ts";
import type { Response } from "../ipc/protocol.ts";
import { jsonResponse } from "../ipc/result.ts";
import { browserTimeout } from "../runtime/timeout.ts";
import { readJson } from "../storage/files.ts";
import { loadCheckPage } from "./goto.ts";

const DEFAULT_VRT_DIR = ".boathook/vrt";
const filenamePart = z
	.string()
	.trim()
	.min(1)
	.regex(/^[^/\\\0]+$/);
const dimension = z.number().int().positive().max(10_000_000);
export const vrtThreshold = z.number().min(0).max(100);
const vrtConfig = z.strictObject({
	threshold: vrtThreshold.default(5),
	viewports: z
		.array(
			z.strictObject({
				name: filenamePart,
				width: dimension,
				height: dimension,
			}),
		)
		.min(1)
		.default([
			{ name: "mobile", width: 375, height: 667 },
			{ name: "desktop", width: 1440, height: 900 },
		]),
	pages: z
		.array(z.strictObject({ name: filenamePart, url: z.url() }))
		.default([]),
	waitAfterNavigation: z
		.enum(["load", "domcontentloaded", "networkidle", "commit"])
		.default("domcontentloaded"),
});
type VrtConfig = z.output<typeof vrtConfig>;
const DEFAULT_CONFIG = vrtConfig.parse({});
async function loadConfig() {
	return (
		(await readJson(join(DEFAULT_VRT_DIR, "config.json"), vrtConfig)) ??
		DEFAULT_CONFIG
	);
}

export function vrtInit(): Response {
	const dirs = [
		DEFAULT_VRT_DIR,
		join(DEFAULT_VRT_DIR, "baselines"),
		join(DEFAULT_VRT_DIR, "current"),
		join(DEFAULT_VRT_DIR, "diffs"),
	];

	for (const dir of dirs) {
		mkdirSync(dir, { recursive: true });
	}

	const configPath = join(DEFAULT_VRT_DIR, "config.json");
	if (!existsSync(configPath)) {
		writeFileSync(configPath, `${JSON.stringify(DEFAULT_CONFIG, null, 2)}\n`);
	}

	return {
		ok: true,
		data: `VRT initialized in ${DEFAULT_VRT_DIR}/\n  baselines/  — baseline screenshots\n  current/    — current screenshots\n  diffs/      — diff images\n  config.json — VRT configuration`,
	};
}

function captureTargets(config: VrtConfig, urls: readonly string[]) {
	const pages = urls.length
		? urls.map((url) => ({
				url,
				name:
					new URL(url).pathname.replace(/\//g, "-").replace(/^-|-$/g, "") ||
					"home",
			}))
		: config.pages;
	const targets = new Map<
		string,
		{ url: string; viewport: VrtConfig["viewports"][number] }
	>();
	for (const { name, url } of pages) {
		for (const viewport of config.viewports) {
			const filename = `${name}-${viewport.name}.png`;
			if (targets.has(filename))
				throw new Error(
					`Multiple VRT targets produce ${filename}. Use distinct page and viewport names.`,
				);
			targets.set(filename, { url, viewport });
		}
	}
	return targets;
}

// Publish captures only after every target has loaded and rendered. Failed
// runs must never replace an existing baseline with a partial set or error page.
async function captureSet(
	page: Page,
	config: VrtConfig,
	targets: ReturnType<typeof captureTargets>,
	directory: string,
	deadline?: number,
) {
	mkdirSync(directory, { recursive: true });
	const staging = mkdtempSync(join(directory, ".capture-"));
	try {
		for (const [
			filename,
			{
				url,
				viewport: { width, height },
			},
		] of targets) {
			await page.setViewportSize({ width, height });
			await loadCheckPage(page, url, deadline, config.waitAfterNavigation);
			await page.screenshot({
				path: join(staging, filename),
				fullPage: true,
				timeout: browserTimeout(deadline),
			});
		}
		for (const name of targets.keys())
			renameSync(join(staging, name), join(directory, name));
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
}

export async function vrtBaseline(
	page: Page,
	urls: readonly string[] = [],
	deadline?: number,
): Promise<Response> {
	const config = await loadConfig();
	const targets = captureTargets(config, urls);

	if (targets.size === 0) {
		return {
			ok: false,
			error:
				"No pages configured. Use --url <url> or add pages to .boathook/vrt/config.json",
		};
	}

	const baselinesDir = join(DEFAULT_VRT_DIR, "baselines");
	await captureSet(page, config, targets, baselinesDir, deadline);
	const captured = [...targets.keys()];
	return {
		ok: true,
		data: `Captured ${captured.length} baseline screenshot(s):\n${captured.map((f) => `  ${f}`).join("\n")}`,
	};
}

export async function vrtCheck(
	page: Page,
	options: {
		url?: readonly string[];
		threshold?: number;
		json?: boolean;
		deadline?: number;
	} = {},
): Promise<Response> {
	const config = await loadConfig();
	const baselinesDir = join(DEFAULT_VRT_DIR, "baselines");
	const currentDir = join(DEFAULT_VRT_DIR, "current");
	const diffsDir = join(DEFAULT_VRT_DIR, "diffs");

	if (!existsSync(baselinesDir)) {
		return {
			ok: false,
			error:
				"No baselines found. Run 'boathook --session NAME vrt baseline' first.",
		};
	}

	const threshold = options.threshold ?? config.threshold;
	if (!Number.isFinite(threshold) || threshold < 0 || threshold > 100)
		return {
			ok: false,
			error: "VRT threshold must be a percentage from 0 to 100.",
		};

	// List baseline files
	const baselineFiles = readdirSync(baselinesDir).filter((f) =>
		f.endsWith(".png"),
	);
	if (baselineFiles.length === 0) {
		return {
			ok: false,
			error: "No baseline screenshots found in baselines/ directory.",
		};
	}

	const targets = captureTargets(config, options.url ?? []);
	const unmatched = baselineFiles.find((filename) => !targets.has(filename));
	if (unmatched)
		return {
			ok: false,
			error: `No matching URL and viewport for ${unmatched}. Configure its page or repeat --url from vrt baseline.`,
		};
	const baselineNames = new Set(baselineFiles);
	const missing = [...targets.keys()].filter(
		(filename) => !baselineNames.has(filename),
	);
	if (missing.length)
		return {
			ok: false,
			error: `Missing baseline screenshots: ${missing.join(", ")}. Run vrt baseline for these targets.`,
		};

	await captureSet(page, config, targets, currentDir, options.deadline);
	mkdirSync(diffsDir, { recursive: true });
	const results: {
		name: string;
		pass: boolean;
		similarity: number;
		diffPixels: number;
		totalPixels: number;
		diffImagePath?: string;
	}[] = [];

	for (const baselineFile of targets.keys()) {
		const nameWithoutExt = baselineFile.slice(0, -4);
		const currentPath = join(currentDir, baselineFile);
		// Compare. The vrt threshold is a pass/fail *percentage*; the third
		// argument of compareScreenshots is a per-pixel colour tolerance
		// (0-255), so keep the library default there rather than conflating
		// the two meanings.
		const baselinePath = join(baselinesDir, baselineFile);
		const diffDstPath = join(
			diffsDir,
			baselineFile.replace(/\.png$/, "-diff.png"),
		);
		const diffResult = compareScreenshots(
			currentPath,
			baselinePath,
			undefined,
			diffDstPath,
		);

		const pass = diffResult.similarity >= 100 - threshold;
		results.push({
			name: nameWithoutExt,
			pass,
			similarity: diffResult.similarity,
			diffPixels: diffResult.diffPixels,
			totalPixels: diffResult.totalPixels,
			diffImagePath: diffResult.diffImagePath,
		});
	}

	const allPass = results.every((r) => r.pass);
	const passCount = results.filter((r) => r.pass).length;
	const failCount = results.filter((r) => !r.pass).length;

	if (options.json) {
		const report = { pass: allPass, passCount, failCount, results };
		return allPass
			? jsonResponse(report, 2)
			: { ok: false, error: JSON.stringify(report, null, 2) };
	}

	const lines: string[] = [];
	lines.push(
		`VRT Check: ${allPass ? "PASS" : "FAIL"} (${passCount}/${results.length} passed)`,
	);
	lines.push("");

	for (const r of results) {
		const icon = r.pass ? "PASS" : "FAIL";
		lines.push(
			`  [${icon}] ${r.name}: ${r.similarity}% similar (${r.diffPixels} diff pixels)`,
		);
	}

	if (!allPass) {
		lines.push("");
		lines.push("Diff images saved to .boathook/vrt/diffs/");
		lines.push(
			"Run 'boathook --session NAME vrt update --all' to accept current as new baselines.",
		);
	}

	if (allPass) {
		return { ok: true, data: lines.join("\n") };
	}
	return { ok: false, error: lines.join("\n") };
}

export function vrtUpdate(
	selection: { all: true } | { name: string },
): Response {
	const currentDir = join(DEFAULT_VRT_DIR, "current");
	const baselinesDir = join(DEFAULT_VRT_DIR, "baselines");

	if (!existsSync(currentDir)) {
		return {
			ok: false,
			error:
				"No current screenshots found. Run 'boathook --session NAME vrt check' first.",
		};
	}

	mkdirSync(baselinesDir, { recursive: true });

	const baselineFiles = new Set(
		readdirSync(baselinesDir).filter((file) => file.endsWith(".png")),
	);
	const currentFiles = readdirSync(currentDir).filter((file) =>
		baselineFiles.has(file),
	);

	if (currentFiles.length === 0) {
		return {
			ok: false,
			error: "No matching screenshots for existing baselines.",
		};
	}

	const updated: string[] = [];

	for (const file of currentFiles) {
		const nameWithoutExt = file.replace(/\.png$/, "");
		if (
			"all" in selection ||
			selection.name === nameWithoutExt ||
			selection.name === file
		) {
			copyFileSync(join(currentDir, file), join(baselinesDir, file));
			updated.push(file);
		}
	}

	if (updated.length === 0) {
		return {
			ok: false,
			error: `No matching screenshots found for: ${"name" in selection ? selection.name : "all"}`,
		};
	}

	return {
		ok: true,
		data: `Updated ${updated.length} baseline(s):\n${updated.map((f) => `  ${f}`).join("\n")}`,
	};
}

export function vrtList(json: boolean): Response {
	const baselinesDir = join(DEFAULT_VRT_DIR, "baselines");

	if (!existsSync(baselinesDir)) {
		if (json) return jsonResponse([]);
		return {
			ok: true,
			data: "No baselines directory found. Run 'boathook --session NAME vrt init' first.",
		};
	}

	const files = readdirSync(baselinesDir).filter((f) => f.endsWith(".png"));

	if (json)
		return jsonResponse(
			files.map((name) => ({ name, path: join(baselinesDir, name) })),
		);
	if (files.length === 0) {
		return { ok: true, data: "No baseline screenshots found." };
	}

	const lines: string[] = [`${files.length} baseline(s):`, ""];

	for (const file of files) {
		const filepath = join(baselinesDir, file);
		const stats = statSync(filepath);
		const sizeKb = (stats.size / 1024).toFixed(1);
		lines.push(`  ${file}  (${sizeKb} KB)`);
	}

	return { ok: true, data: lines.join("\n") };
}
