import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright";
import { compareScreenshots } from "../artifacts/visual-diff.ts";
import type { Response } from "../ipc/protocol.ts";
import { jsonResponse } from "../ipc/result.ts";

type VrtConfig = {
	threshold: number;
	viewports: { name: string; width: number; height: number }[];
	pages: { name: string; url: string }[];
	waitAfterNavigation?: string;
};

const DEFAULT_VRT_DIR = ".boathook/vrt";
const DEFAULT_CONFIG: VrtConfig = {
	threshold: 5,
	viewports: [
		{ name: "mobile", width: 375, height: 667 },
		{ name: "desktop", width: 1440, height: 900 },
	],
	pages: [],
	waitAfterNavigation: "domcontentloaded",
};

function loadConfig(): VrtConfig {
	const configPath = join(DEFAULT_VRT_DIR, "config.json");
	if (existsSync(configPath)) {
		try {
			const raw = readFileSync(configPath, "utf-8");
			const parsed = JSON.parse(raw) as Partial<VrtConfig>;
			return {
				threshold: parsed.threshold ?? DEFAULT_CONFIG.threshold,
				viewports:
					parsed.viewports && parsed.viewports.length > 0
						? parsed.viewports
						: DEFAULT_CONFIG.viewports,
				pages: parsed.pages ?? DEFAULT_CONFIG.pages,
				waitAfterNavigation:
					parsed.waitAfterNavigation ?? DEFAULT_CONFIG.waitAfterNavigation,
			};
		} catch {
			return { ...DEFAULT_CONFIG };
		}
	}
	return { ...DEFAULT_CONFIG };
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

export async function vrtBaseline(
	page: Page,
	urls: readonly string[] = [],
): Promise<Response> {
	const config = loadConfig();
	const targets = captureTargets(config, urls);

	if (targets.size === 0) {
		return {
			ok: false,
			error:
				"No pages configured. Use --url <url> or add pages to .boathook/vrt/config.json",
		};
	}

	const baselinesDir = join(DEFAULT_VRT_DIR, "baselines");
	mkdirSync(baselinesDir, { recursive: true });
	const captured: string[] = [];
	const waitEvent = (config.waitAfterNavigation ?? "domcontentloaded") as
		| "load"
		| "domcontentloaded"
		| "networkidle"
		| "commit";

	for (const [filename, { url, viewport }] of targets) {
		await page.setViewportSize({
			width: viewport.width,
			height: viewport.height,
		});
		await page.goto(url, { waitUntil: waitEvent });
		await page.screenshot({
			path: join(baselinesDir, filename),
			fullPage: true,
		});
		captured.push(filename);
	}

	return {
		ok: true,
		data: `Captured ${captured.length} baseline screenshot(s):\n${captured.map((f) => `  ${f}`).join("\n")}`,
	};
}

export async function vrtCheck(
	page: Page,
	options: { url?: readonly string[]; threshold?: number; json?: boolean } = {},
): Promise<Response> {
	const config = loadConfig();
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

	mkdirSync(currentDir, { recursive: true });
	mkdirSync(diffsDir, { recursive: true });
	const waitEvent = (config.waitAfterNavigation ?? "domcontentloaded") as
		| "load"
		| "domcontentloaded"
		| "networkidle"
		| "commit";

	const results: {
		name: string;
		pass: boolean;
		similarity: number;
		diffPixels: number;
		totalPixels: number;
		diffImagePath?: string;
	}[] = [];

	for (const [baselineFile, target] of targets) {
		const nameWithoutExt = baselineFile.replace(/\.png$/, "");
		await page.setViewportSize({
			width: target.viewport.width,
			height: target.viewport.height,
		});
		await page.goto(target.url, { waitUntil: waitEvent });

		// Capture current screenshot
		const currentPath = join(currentDir, baselineFile);
		await page.screenshot({ path: currentPath, fullPage: true });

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
	const previousDiffs = new Set(
		[...baselineFiles].map((file) => file.replace(/\.png$/, "-diff.png")),
	);
	const currentFiles = readdirSync(currentDir).filter(
		(file) =>
			file.endsWith(".png") &&
			(!previousDiffs.has(file) || baselineFiles.has(file)),
	);

	if (currentFiles.length === 0) {
		return {
			ok: false,
			error: "No current screenshots to update from.",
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
