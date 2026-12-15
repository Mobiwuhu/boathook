import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright";
import { artifactDirectory } from "../artifacts/store.ts";
import { compareScreenshots } from "../artifacts/visual-diff.ts";
import type { SnapshotView } from "../browser/snapshot-history.ts";
import type { CommandConfig } from "../config/schema.ts";
import { resolveFlow } from "../flows/loader.ts";
import { interpolateVars, parseVars } from "../flows/variables.ts";
import type { Response } from "../ipc/protocol.ts";
import { jsonResponse } from "../ipc/result.ts";
import { browserTimeout } from "../runtime/timeout.ts";
import { readSnapshotTree } from "./snapshot.ts";
import {
	compareSnapshotTrees,
	formatSnapshotChanges,
	hasSnapshotChanges,
	type SnapshotChanges,
} from "./snapshot-diff.ts";

type Options = SnapshotView & {
	flow?: string;
	vars?: string[];
	waitUntil?: "load" | "domcontentloaded" | "networkidle";
	screenshot?: boolean;
	full?: boolean;
	threshold?: number;
};

type PagePair = { baseline: string; current: string; name: string };
type VisualDiff = ReturnType<typeof compareScreenshots> & {
	baselineScreenshot: string;
	currentScreenshot: string;
};
type PageDiff = PagePair & {
	changes?: SnapshotChanges;
	visual?: VisualDiff;
	error?: string;
};

function deploymentUrl(value: string, path: string) {
	const absolute = URL.parse(path);
	if (absolute)
		return new URL(absolute.pathname + absolute.search + absolute.hash, value)
			.href;
	const url = new URL(value);
	return new URL(
		`${url.pathname.replace(/\/$/, "")}/${path.replace(/^\//, "")}`,
		url.origin,
	).href;
}

export async function handleDiffUrl(
	page: Page,
	baseline: string,
	current: string,
	options: Options,
	context: {
		config: CommandConfig | null;
		cwd?: string;
		json?: boolean;
		deadline?: number;
		signal?: AbortSignal;
	},
): Promise<Response> {
	const pairs: PagePair[] = [{ baseline, current, name: "page" }];
	if (options.flow) {
		const { flow, error } = resolveFlow(
			options.flow,
			context.config?.projectDir,
			context.cwd,
		);
		if (!flow) return { ok: false, error };
		const vars = parseVars(
			(options.vars ?? []).flatMap((entry) => ["--var", entry]),
		);
		const pages = flow.steps.flatMap((step) =>
			"command" in step &&
			step.command === "goto" &&
			typeof step.input?.url === "string"
				? [interpolateVars(step.input.url, vars)]
				: [],
		);
		if (!pages.length)
			return {
				ok: false,
				error: "The comparison Flow must contain at least one goto step.",
			};
		pairs.length = 0;
		for (const path of pages)
			pairs.push({
				baseline: deploymentUrl(baseline, path),
				current: deploymentUrl(current, path),
				name: path,
			});
	}
	const diffDir = options.screenshot ? artifactDirectory("diffs") : undefined;
	if (diffDir) mkdirSync(diffDir, { recursive: true });
	const results: PageDiff[] = [];
	const waitUntil = options.waitUntil ?? "load";
	const fullPage = options.full ?? !!options.flow;
	for (const pair of pairs) {
		context.signal?.throwIfAborted();
		const result: PageDiff = { ...pair };
		results.push(result);
		const directory = diffDir && mkdtempSync(join(diffDir, "url-"));
		const paths = directory && {
			baselineScreenshot: join(directory, "baseline.png"),
			currentScreenshot: join(directory, "current.png"),
		};
		try {
			await page.goto(pair.baseline, {
				waitUntil,
				timeout: browserTimeout(context.deadline),
			});
			const before = await readSnapshotTree(page, {
				...options,
				deadline: context.deadline,
				signal: context.signal,
			});
			if (paths) {
				await page.screenshot({
					path: paths.baselineScreenshot,
					fullPage,
					timeout: browserTimeout(context.deadline),
				});
			}
			await page.goto(pair.current, {
				waitUntil,
				timeout: browserTimeout(context.deadline),
			});
			const after = await readSnapshotTree(page, {
				...options,
				deadline: context.deadline,
				signal: context.signal,
			});
			result.changes = compareSnapshotTrees(before, after);
			if (paths) {
				await page.screenshot({
					path: paths.currentScreenshot,
					fullPage,
					timeout: browserTimeout(context.deadline),
				});
				result.visual = {
					...paths,
					...compareScreenshots(
						paths.currentScreenshot,
						paths.baselineScreenshot,
						(options.threshold ?? 0.1) * 255,
					),
				};
			}
		} catch (error) {
			if (directory) rmSync(directory, { recursive: true, force: true });
			context.signal?.throwIfAborted();
			result.error = error instanceof Error ? error.message : String(error);
		}
	}
	const changed = results.some(
		({ changes, visual }) =>
			(changes && hasSnapshotChanges(changes)) ||
			(visual && visual.diffPixels > 0),
	);
	const report = context.json
		? jsonResponse({ changed, pages: results })
		: {
				ok: true as const,
				data: results
					.map((result) => {
						const lines = [`${result.baseline} → ${result.current}`];
						if (result.changes)
							lines.push(formatSnapshotChanges(result.changes));
						if (result.visual) {
							lines.push(
								"Visual similarity " +
									result.visual.similarity.toFixed(1) +
									"%",
							);
							lines.push(
								result.visual.baselineScreenshot,
								result.visual.currentScreenshot,
							);
							if (result.visual.diffImagePath)
								lines.push(result.visual.diffImagePath);
						}
						if (result.error) lines.push(result.error);
						return lines.join("\n");
					})
					.join("\n\n"),
			};
	return results.some(({ error }) => error)
		? { ok: false, error: "One or more URL comparisons failed.", report }
		: report;
}
