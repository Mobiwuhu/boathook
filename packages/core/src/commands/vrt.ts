import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { t } from "@boathook/i18n";
import type { Page } from "playwright";
import { z } from "zod";
import { artifactFile } from "../artifacts/store.ts";
import { compareScreenshots } from "../artifacts/visual-diff.ts";
import type { Response } from "../ipc/protocol.ts";
import { jsonResponse } from "../ipc/result.ts";

import { readJson } from "../storage/files.ts";
import { loadCapturePage } from "./goto.ts";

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

export function vrtInit(json = false): Response {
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
	const created = !existsSync(configPath);
	if (created) {
		writeFileSync(configPath, `${JSON.stringify(DEFAULT_CONFIG, null, 2)}\n`);
	}

	if (json)
		return jsonResponse({
			directory: resolve(DEFAULT_VRT_DIR),
			configPath: resolve(configPath),
			created,
		});
	return {
		ok: true,
		data: t("commands.vrt.vrtInitializedInBaselinesBaselineScreenshots", {
			DEFAULT_VRT_DIR,
		}),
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
					t("commands.vrt.multipleVrtTargetsProduceUseDistinct", { filename }),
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
			const capture = await loadCapturePage(page, url, {
				viewport: { width, height },
				waitUntil: config.waitAfterNavigation,
			});
			await capture(join(staging, filename));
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
	json = false,
): Promise<Response> {
	const config = await loadConfig();
	const targets = captureTargets(config, urls);

	if (targets.size === 0) {
		return {
			ok: false,
			error: t("commands.vrt.noPagesConfiguredUseUrlUrl"),
		};
	}

	const baselinesDir = join(DEFAULT_VRT_DIR, "baselines");
	await captureSet(page, config, targets, baselinesDir);
	const captured = [...targets.keys()];
	if (json) return jsonResponse({ directory: resolve(baselinesDir), captured });
	return {
		ok: true,
		data: t("commands.vrt.capturedBaselineScreenshotS", {
			length: captured.length,
			captured: captured.map((f) => `  ${f}`).join("\n"),
		}),
	};
}

export async function vrtCheck(
	page: Page,
	options: {
		url?: readonly string[];
		threshold?: number;
		json?: boolean;
	} = {},
): Promise<Response> {
	const config = await loadConfig();
	const baselinesDir = join(DEFAULT_VRT_DIR, "baselines");
	const currentDir = join(DEFAULT_VRT_DIR, "current");
	const diffsDir = join(DEFAULT_VRT_DIR, "diffs");

	if (!existsSync(baselinesDir)) {
		return {
			ok: false,
			error: t("commands.vrt.noBaselinesFoundRunSessionName"),
		};
	}

	const threshold = options.threshold ?? config.threshold;
	if (!Number.isFinite(threshold) || threshold < 0 || threshold > 100)
		return {
			ok: false,
			error: t("commands.vrt.vrtThresholdMustBePercentageFrom"),
		};

	// List baseline files
	const baselineFiles = readdirSync(baselinesDir).filter((f) =>
		f.endsWith(".png"),
	);
	if (baselineFiles.length === 0) {
		return {
			ok: false,
			error: t("commands.vrt.noBaselineScreenshotsFoundInBaselines"),
		};
	}

	const targets = captureTargets(config, options.url ?? []);
	const unmatched = baselineFiles.find((filename) => !targets.has(filename));
	if (unmatched)
		return {
			ok: false,
			error: t("commands.vrt.noMatchingUrlAndViewportConfigure", { unmatched }),
		};
	const baselineNames = new Set(baselineFiles);
	const missing = [...targets.keys()].filter(
		(filename) => !baselineNames.has(filename),
	);
	if (missing.length)
		return {
			ok: false,
			error: t("commands.vrt.missingBaselineScreenshotsRunVrtBaseline", {
				missing: missing.join(", "),
			}),
		};

	await captureSet(page, config, targets, currentDir);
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
			: {
					ok: false,
					error: t("commands.vrt.vrtCheckPassed", {
						suffix: "FAIL",
						passCount,
						length: results.length,
					}),
					report: jsonResponse(report),
				};
	}

	const lines: string[] = [];
	lines.push(
		t("commands.vrt.vrtCheckPassed", {
			suffix: allPass ? "PASS" : "FAIL",
			passCount,
			length: results.length,
		}),
	);
	lines.push("");

	for (const r of results) {
		const icon = r.pass ? "PASS" : "FAIL";
		lines.push(
			t("commands.vrt.similarDiffPixels", {
				icon,
				name: r.name,
				similarity: r.similarity,
				diffPixels: r.diffPixels,
			}),
		);
	}

	if (!allPass) {
		lines.push("");
		lines.push(t("commands.vrt.diffImagesSavedVrtDiffs"));
		lines.push(t("commands.vrt.runSessionNameVrtUpdateAll"));
	}

	if (allPass) {
		return { ok: true, data: lines.join("\n") };
	}
	return { ok: false, error: lines.join("\n") };
}

export function vrtUpdate(
	selection: { all: true } | { name: string },
	json = false,
): Response {
	const currentDir = join(DEFAULT_VRT_DIR, "current");
	const baselinesDir = join(DEFAULT_VRT_DIR, "baselines");

	if (!existsSync(currentDir)) {
		return {
			ok: false,
			error: t("commands.vrt.noCurrentScreenshotsFoundRunSession"),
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
			error: t("commands.vrt.noMatchingScreenshotsExistingBaselines"),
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
			error: t("commands.vrt.noMatchingScreenshotsFound", {
				suffix: "name" in selection ? selection.name : "all",
			}),
		};
	}

	if (json) return jsonResponse({ directory: resolve(baselinesDir), updated });
	return {
		ok: true,
		data: t("commands.vrt.updatedBaselineS", {
			length: updated.length,
			updated: updated.map((f) => `  ${f}`).join("\n"),
		}),
	};
}

export function vrtList(json: boolean): Response {
	const baselinesDir = join(DEFAULT_VRT_DIR, "baselines");

	if (!existsSync(baselinesDir)) {
		if (json) return jsonResponse([]);
		return {
			ok: true,
			data: t("commands.vrt.noBaselinesDirectoryFoundRunSession"),
		};
	}

	const files = readdirSync(baselinesDir)
		.filter((name) => name.endsWith(".png"))
		.map((name) => artifactFile(baselinesDir, name))
		.filter((file) => file !== undefined);

	if (json)
		return jsonResponse(files.map(({ name, path }) => ({ name, path })));
	if (files.length === 0) {
		return { ok: true, data: t("commands.vrt.noBaselineScreenshotsFound") };
	}

	const lines: string[] = [`${files.length} baseline(s):`, ""];

	for (const { name, sizeBytes } of files) {
		const sizeKb = (sizeBytes / 1024).toFixed(1);
		lines.push(`  ${name}  (${sizeKb} KB)`);
	}

	return { ok: true, data: lines.join("\n") };
}
