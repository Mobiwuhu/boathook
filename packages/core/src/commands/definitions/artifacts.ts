import { statSync } from "node:fs";
import { extname, resolve } from "node:path";
import { t } from "@boathook/i18n";
import { z } from "zod";
import {
	type ArtifactKind,
	artifactCleanOptions,
	artifactDirectory,
	cleanArtifactFiles,
	SCREENSHOT_ARTIFACT_KIND,
	TRACE_ARTIFACT_KIND,
	VIDEO_ARTIFACT_KIND,
} from "../../artifacts/store.ts";
import { VIDEO_STOP_TIMEOUT_MS } from "../../artifacts/video-export.ts";
import { videoLabel } from "../../ipc/protocol.ts";
import { handleScreenshotDiff } from "../diff-screenshot.ts";
import { handlePdf } from "../pdf.ts";
import { traceStatus } from "../queries.ts";
import { handleScreenshot } from "../screenshot.ts";
import { countScreenshots, listScreenshots } from "../screenshots.ts";
import { listTraces, viewTrace } from "../trace.ts";
import {
	listVideos,
	markVideo,
	parseVideoFps,
	parseVideoSize,
	startVideo,
	stopVideo,
	videoUsage,
} from "../video.ts";
import {
	callerPath,
	commandGroup,
	inspectCommand,
	parsedContextCommand,
	parsedPageCommand,
	parsedQueryCommand,
	parsedSessionCommand,
	readPage,
	type SessionInvocation,
} from "./definition.ts";

export const colorThreshold = z
	.number()
	.min(0)
	.max(1)
	.optional()
	.describe(t("help.artifacts.perChannelColorToleranceFromDefault"));

// Check a caller-supplied destination before acquiring the page or publishing
// new driver refs. The artifact store still commits via a temporary file.
function imageOutput(path: string | undefined, extensions: string[]) {
	if (path === undefined) return;
	const extension = extname(path).toLowerCase();
	if (!path || !extensions.includes(extension))
		throw new Error(
			t("help.artifacts.expectedAnImagePathEndingIn", {
				extensions: extensions.join(", "),
			}),
		);
	const existing = statSync(path, { throwIfNoEntry: false });
	if (existing && !existing.isFile())
		throw new Error(t("help.artifacts.imageOutputMustBeFile"));
}

export const screenshotDiffCommand = parsedPageCommand({
	behavior: readPage,
	description: t("help.artifacts.compareCurrentScreenshotBaselineImage"),
	usage: t("help.artifacts.sessionNameDiffScreenshotBaselineFile"),
	options: z
		.object({
			baseline: callerPath(),
			output: callerPath().optional(),
			threshold: colorThreshold,
			full: z
				.boolean()
				.optional()
				.describe(t("help.artifacts.compareWholePage")),
			selector: z
				.string()
				.min(1)
				.optional()
				.describe(t("help.artifacts.compareOneElementInSelectedFrame")),
		})
		.refine(({ full, selector }) => !full || !selector, {
			error: () => t("help.artifacts.chooseFullOrSelector"),
		}),
	plan: ({ options: { baseline, output } }) => {
		imageOutput(output, [".png"]);
		if (output && resolve(output) === resolve(baseline))
			throw new Error(t("help.artifacts.chooseAnOutputPathDifferentFrom"));
		return {};
	},
	run: ({ environment, target, input, request, signal }) =>
		handleScreenshotDiff(
			{ sampleImage: environment.sampleImage, target },
			input.options,
			{ json: request.json, signal },
		),
});

function cleanCommand(
	kind: ArtifactKind,
	directory: (context: Pick<SessionInvocation, "videoState">) => string = () =>
		artifactDirectory(kind.directory),
) {
	return parsedSessionCommand({
		description: t("help.artifacts.deleteSaved", { plural: kind.label() }),
		options: artifactCleanOptions,
		run: (context) =>
			cleanArtifactFiles({
				kind,
				dir: directory(context),
				json: context.request.json,
				...context.input.options,
			}),
	});
}

export const artifactsCommands = {
	screenshot: commandGroup(
		{
			description: t("help.artifacts.captureAndManageScreenshots"),
			usage: t("help.artifacts.sessionNameScreenshotTakeOutPath"),
		},
		{
			take: parsedPageCommand({
				behavior: readPage,
				description: t("help.artifacts.takeScreenshotAndReportMeasuredPixel"),
				usage: t("help.artifacts.sessionNameScreenshotTakeOutPath2"),
				options: z
					.object({
						out: callerPath().optional(),
						full: z
							.boolean()
							.optional()
							.describe(t("help.artifacts.captureWholePageDefaultViewport")),
						selector: z
							.string()
							.min(1)
							.optional()
							.describe(t("help.artifacts.captureOneElementInSelectedFrame")),
						annotate: z
							.boolean()
							.optional()
							.describe(
								t("help.artifacts.labelVisibleReferencesFromFreshInteractive"),
							),
					})
					.refine(({ full, selector }) => !full || !selector, {
						error: () => t("help.artifacts.chooseFullOrSelector"),
					}),
				plan: ({ options }) => {
					const out =
						options.out && !extname(options.out)
							? `${options.out}.png`
							: options.out;
					imageOutput(out, [".png", ".jpg", ".jpeg"]);
					return {
						run: ({ environment, identity, request, config, target }) =>
							handleScreenshot(
								{ capture: environment.capture, target },
								{ ...options, out },
								{
									identity,
									json: request.json,
									retention: config?.artifacts?.retention?.screenshots,
								},
							),
					};
				},
			}),
			list: inspectCommand({
				description: t("help.artifacts.listScreenshots"),
				run: ({ request }) => listScreenshots(request.json),
			}),
			count: inspectCommand({
				description: t("help.artifacts.countScreenshots"),
				run: ({ request }) => countScreenshots(request.json),
			}),
			clean: cleanCommand(SCREENSHOT_ARTIFACT_KIND),
		},
	),
	pdf: parsedPageCommand({
		behavior: readPage,
		description: t("help.artifacts.exportPageAsPdf"),
		usage: t("help.artifacts.sessionNamePdfOutPathIf"),
		options: z.object({ out: callerPath().optional() }),

		run: ({ page, input, request }) =>
			handlePdf(page, input.options.out, request.json),
	}),
	trace: commandGroup(
		{
			description: t("help.artifacts.recordViewAndManagePlaywrightTraces"),
			usage: t("help.artifacts.sessionNameTraceStartScreenshotsSnapshots"),
		},
		{
			start: parsedContextCommand({
				description: t("help.artifacts.startRecordingTrace"),
				options: z.object({
					screenshots: z.boolean().optional(),
					snapshots: z.boolean().optional(),
				}),
				run: ({ sessionContext, trace, input, request }) =>
					trace.start(sessionContext.tracing, input.options, request.json),
			}),
			stop: parsedContextCommand({
				description: t("help.artifacts.stopRecordingAndSaveTrace"),
				defaultTimeoutMs: 30_000,
				options: z.object({ out: callerPath().optional() }),
				run: ({ sessionContext, trace, input, request }) =>
					trace.stop(sessionContext.tracing, input.options.out, request.json),
			}),
			status: parsedQueryCommand({
				description: t("help.artifacts.readLastPublishedTraceRecordingState"),
				run: traceStatus,
			}),
			list: inspectCommand({
				description: t("help.artifacts.listSavedTraces"),
				run: ({ request }) => listTraces(undefined, request.json),
			}),
			view: parsedSessionCommand({
				description: t("help.artifacts.openSavedTraceInViewer"),
				args: z.object({ target: callerPath().optional() }),
				options: z.object({
					latest: z.boolean().optional(),
					port: z.string().optional(),
				}),
				run: ({ input, executionDeadline, signal, request }) =>
					viewTrace(
						{ path: input.args.target, ...input.options, json: request.json },
						{ executionDeadline, signal },
					),
			}),
			clean: cleanCommand(TRACE_ARTIFACT_KIND),
		},
	),
	video: commandGroup(
		{
			description: t("help.artifacts.recordTabAndManageVideos"),
			usage: videoUsage,
		},
		{
			start: parsedSessionCommand({
				target: "page",
				description: t("help.artifacts.startRecordingSelectedTab"),
				options: z.object({
					size: z.string().optional(),
					fps: z.string().optional(),
					cursor: z.boolean().optional(),
					title: videoLabel
						.optional()
						.describe(t("help.artifacts.videoTitleMetadata")),
				}),
				plan: ({ options }) => {
					const size =
						options.size === undefined
							? undefined
							: parseVideoSize(options.size);
					if (options.size !== undefined && !size)
						throw new Error(t("help.artifacts.invalidSizeFormatExpectedWxhE"));
					const fps =
						options.fps === undefined ? undefined : parseVideoFps(options.fps);
					if (options.fps !== undefined && !fps)
						throw new Error(t("help.artifacts.invalidFpsExpectedIntegerRange"));
					return {
						run: ({ withPage, videoState, trace, request }) =>
							withPage(({ page, signal }) =>
								startVideo(
									videoState,
									page,
									size,
									trace.capturesScreens,
									request.json,
									{
										fps,
										cursor: options.cursor,
										title: options.title,
										signal,
									},
								),
							),
					};
				},
			}),
			stop: parsedContextCommand({
				description: t("help.artifacts.stopRecordingAndSaveVideo"),
				defaultTimeoutMs: VIDEO_STOP_TIMEOUT_MS,
				options: z.object({ out: callerPath().min(1).optional() }),
				run: ({ input, videoState, request, signal }) =>
					stopVideo(videoState, input.options.out, request.json, signal),
			}),
			mark: parsedSessionCommand({
				description: t("help.artifacts.markVideoStepLabel"),
				keepsSnapshot: true,
				args: z.object({
					label: videoLabel,
				}),
				run: ({ input, videoState, request }) =>
					markVideo(videoState, input.args.label, request.json),
			}),
			status: parsedQueryCommand({
				description: t("help.artifacts.showActiveVideoRecordingStatus"),
				run: ({ videoStatus, json }) => videoStatus(json),
			}),
			list: inspectCommand({
				description: t("help.artifacts.listSavedVideos"),
				run: ({ videoState, request }) =>
					listVideos(videoState.directory, request.json),
			}),
			clean: cleanCommand(
				VIDEO_ARTIFACT_KIND,
				({ videoState }) => videoState.directory,
			),
		},
	),
};
