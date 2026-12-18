import { t } from "@boathook/i18n";
import {
	artifactDirectory,
	defaultArtifactPath,
	writeArtifact,
} from "../artifacts/store.ts";
import { comparePixels, decodePng } from "../artifacts/visual-diff.ts";
import type { PageEnvironment } from "../browser/environment.ts";
import type { DocumentRoot } from "../browser/tabs.ts";
import { jsonResponse, type Response } from "../ipc/result.ts";
import { screenshotLocator } from "./screenshot.ts";

const { Image } = Bun as typeof Bun & {
	Image: new (data: Uint8Array) => { png(): { bytes(): Promise<Uint8Array> } };
};

export async function handleScreenshotDiff(
	{
		sampleImage,
		target,
	}: Pick<PageEnvironment, "sampleImage"> & { target: () => DocumentRoot },
	{
		baseline,
		output,
		full,
		selector,
		threshold = 0.1,
	}: {
		baseline: string;
		output?: string;
		full?: boolean;
		selector?: string;
		threshold?: number;
	},
	options: { json?: boolean; signal?: AbortSignal },
): Promise<Response> {
	const path =
		output ?? defaultArtifactPath(artifactDirectory("diffs"), "diff", "png");
	const file = Bun.file(baseline);
	if (!(await file.exists()))
		return {
			ok: false,
			code: "FILE_NOT_FOUND",
			error: t("commands.diffScreenshot.baselineImageNotFound", { baseline }),
		};
	try {
		const baselineBytes = await file.bytes();
		const expected = decodePng(await new Image(baselineBytes).png().bytes());
		const locator = await screenshotLocator(target, selector);
		const capture = await sampleImage({ viewport: !full, locator });
		const actual = decodePng(capture.bytes);
		const comparison = comparePixels(actual, expected, {
			colorTolerance: threshold * 255,
			render: true,
			requireSameSize: true,
		});
		const { diffPixels, totalPixels } = comparison;
		const mismatchPercentage = (diffPixels * 100) / totalPixels;
		const match = diffPixels === 0;
		const size = ({ width, height }: { width: number; height: number }) => ({
			width,
			height,
		});
		const dimensionMismatch = comparison.dimensionMismatch
			? { expected: size(expected), actual: size(actual) }
			: null;
		const data = {
			diffPath: path,
			match,
			mismatchPercentage,
			differentPixels: diffPixels,
			totalPixels,
			dimensionMismatch,
			threshold,
			kind: capture.kind,
			truncated: capture.truncated,
		};
		if (!comparison.image)
			throw new Error(
				t("commands.diffScreenshot.missingRenderedScreenshotDiff"),
			);
		await writeArtifact(path, comparison.image, options.signal);
		const text =
			(match
				? t("commands.diffScreenshot.screenshotMatchesBaseline")
				: t("commands.diffScreenshot.changedPixels", {
						diffPixels,
						totalPixels,
					})) + path;
		const result = options.json
			? jsonResponse(data)
			: { ok: true as const, data: text };
		return {
			...result,
			attachments: [
				{
					path,
					name: t("commands.diffScreenshot.screenshotDiff"),
					contentType: "image/png",
				},
			],
		};
	} catch (error) {
		return {
			ok: false,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}
