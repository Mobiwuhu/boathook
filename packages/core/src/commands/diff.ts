import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { t } from "@boathook/i18n";
import type { Page } from "playwright";
import { artifactDirectory } from "../artifacts/store.ts";
import { compareScreenshots } from "../artifacts/visual-diff.ts";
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

export async function handleDiffUrl(
	page: Page,
	baseline: string,
	current: string,
	options: Options,
	context: {
		json?: boolean;
		deadline?: number;
		signal?: AbortSignal;
	},
): Promise<Response> {
	const diffDir = options.screenshot ? artifactDirectory("diffs") : undefined;
	if (diffDir) mkdirSync(diffDir, { recursive: true });
	const waitUntil = options.waitUntil ?? "load";
	const fullPage = options.full ?? false;
	context.signal?.throwIfAborted();
	const result: PageDiff = { baseline, current, name: "page" };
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
		const before = await read(baseline, paths?.baselineScreenshot);
		const after = await read(current, paths?.currentScreenshot);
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
	const changed = !!(
		(result.changes && hasSnapshotChanges(result.changes)) ||
		(result.visual && result.visual.diffPixels > 0)
	);
	const report = context.json
		? jsonResponse({ changed, pages: [result] })
		: {
				ok: true as const,
				data: formatDiff(result),
			};

	return result.error !== undefined
		? {
				ok: false,
				error: t("commands.diff.oneOrMoreUrlComparisonsFailed"),
				report,
			}
		: report;
}

function formatDiff(result: PageDiff) {
	const lines = [`${result.baseline} → ${result.current}`];
	if (result.changes) lines.push(formatSnapshotChanges(result.changes));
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
		if (result.visual.diffImagePath) lines.push(result.visual.diffImagePath);
	}
	if (result.error) lines.push(result.error);
	return lines.join("\n");
}
