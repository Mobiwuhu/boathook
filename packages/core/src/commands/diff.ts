import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import type { Page } from "playwright";
import { artifactDirectory } from "../artifacts/store.ts";
import { compareScreenshots } from "../artifacts/visual-diff.ts";
import type { CommandConfig, FlowConfig, FlowStep } from "../config/schema.ts";
import { resolveFlow } from "../flows/loader.ts";
import {
	interpolateVars,
	missingFlowVariables,
	parseAssignments,
} from "../flows/variables.ts";
import type { Response } from "../ipc/protocol.ts";
import { jsonResponse } from "../ipc/result.ts";

import { loadCapturePage } from "./goto.ts";
import { readSnapshotTree, type SnapshotView } from "./snapshot.ts";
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

function containsNavigation(step: FlowStep): boolean {
	if ("command" in step) return step.command === "goto";
	if ("while" in step) return step.while.steps.some(containsNavigation);
	return (
		step.if.then.some(containsNavigation) ||
		!!step.if.else?.some(containsNavigation)
	);
}

export function comparisonPaths(
	flow: FlowConfig,
	assignments?: string[],
): string[] {
	const vars = parseAssignments(assignments);
	const missing = missingFlowVariables(flow.variables, vars);
	if (missing.length)
		throw new CommandError(
			"MISSING_FLOW_VARIABLE",
			t("commands.diff.missingVariablesComparisonFlow", {
				missing: missing.join(", "),
			}),
		);
	const pages: string[] = [];
	for (const step of flow.steps) {
		if (!("command" in step)) {
			if (containsNavigation(step))
				throw new Error(t("commands.diff.comparisonFlowGotoStepsMustBe"));
			continue;
		}
		if (step.command !== "goto") continue;
		const input = step.input?.url;
		if (typeof input !== "string" || !input.trim())
			throw new Error(t("commands.diff.eachComparisonFlowGotoStepNeeds"));
		const path = interpolateVars(input, vars, (key) => {
			throw new CommandError(
				"MISSING_FLOW_VARIABLE",
				t("commands.diff.missingVariableInComparisonFlowGoto", { key }),
			);
		});
		if (!path.trim())
			throw new Error(t("commands.diff.comparisonFlowGotoUrlEmptyAfter"));
		const absolute = URL.parse(path);
		if (
			(absolute &&
				absolute.protocol !== "http:" &&
				absolute.protocol !== "https:") ||
			(!absolute && /^[a-z][a-z\d+.-]*:/i.test(path)) ||
			path.startsWith("//")
		)
			throw new Error(t("commands.diff.comparisonFlowGotoStepsRequireHttp"));
		pages.push(path);
	}
	if (!pages.length)
		throw new Error(t("commands.diff.comparisonFlowMustContainAtLeast"));
	return pages;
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
		const pages = comparisonPaths(flow, options.vars);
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
		const directory = diffDir ? mkdtempSync(join(diffDir, "url-")) : undefined;
		const paths = directory
			? {
					baselineScreenshot: join(directory, "baseline.png"),
					currentScreenshot: join(directory, "current.png"),
				}
			: undefined;
		try {
			const read = async (url: string, path?: string) => {
				const capture = await loadCapturePage(page, url, {
					deadline: context.deadline,
					waitUntil,
				});
				const tree = await readSnapshotTree(page, {
					...options,
					deadline: context.deadline,
					signal: context.signal,
				});
				if (path) await capture(path, fullPage);
				return tree;
			};
			const before = await read(pair.baseline, paths?.baselineScreenshot);
			const after = await read(pair.current, paths?.currentScreenshot);
			result.changes = compareSnapshotTrees(before, after);
			if (paths) {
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
								t("commands.diff.visualSimilarity") +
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
		? {
				ok: false,
				error: t("commands.diff.oneOrMoreUrlComparisonsFailed"),
				report,
			}
		: report;
}
