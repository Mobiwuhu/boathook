import { statSync } from "node:fs";
import { extname, resolve } from "node:path";
import { t } from "@boathook/i18n";
import { z } from "incur";
import {
	type ArtifactKind,
	artifactCleanOptions,
	artifactDirectory,
	cleanArtifactFiles,
	SCREENSHOT_ARTIFACT_KIND,
	TRACE_ARTIFACT_KIND,
	VIDEO_ARTIFACT_KIND,
} from "../../artifacts/store.ts";
import { handleScreenshotDiff } from "../diff-screenshot.ts";
import { handlePdf } from "../pdf.ts";
import { traceStatus } from "../queries.ts";
import { handleScreenshot } from "../screenshot.ts";
import { countScreenshots, listScreenshots } from "../screenshots.ts";
import { listTraces, viewTrace } from "../trace.ts";
import {
	listVideos,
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
	timeoutExempt?: boolean,
) {
	return parsedSessionCommand({
		description: t("help.artifacts.deleteSaved", { plural: kind.label() }),
		timeoutExempt,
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
						run: ({
							environment,
							identity,
							request,
							config,
							target,
							signal,
							executionDeadline,
						}) =>
							handleScreenshot(
								{ capture: environment.capture, target },
								{ ...options, out },
								{
									identity,
									json: request.json,
									signal,
									deadline: executionDeadline,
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

		run: ({ page, input }) => handlePdf(page, input.options.out),
	}),
	trace: commandGroup(
		{
			description: t("help.artifacts.recordViewAndManagePlaywrightTraces"),
			usage: t("help.artifacts.sessionNameTraceStartScreenshotsSnapshots"),
			timeoutExempt: true,
		},
		{
			start: parsedContextCommand({
				description: t("help.artifacts.startRecordingTrace"),
				options: z.object({
					screenshots: z.boolean().optional(),
					snapshots: z.boolean().optional(),
				}),
				run: ({ sessionContext, trace, input }) =>
					trace.start(sessionContext.tracing, input.options),
			}),
			stop: parsedContextCommand({
				description: t("help.artifacts.stopRecordingAndSaveTrace"),
				options: z.object({ out: callerPath().optional() }),
				run: ({ sessionContext, trace, input }) =>
					trace.stop(sessionContext.tracing, input.options.out),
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
				run: ({ input }) =>
					viewTrace({ path: input.args.target, ...input.options }),
			}),
			clean: cleanCommand(TRACE_ARTIFACT_KIND),
		},
	),
	video: commandGroup(
		{
			description: t("help.artifacts.recordTabAsWebmAndManage"),
			usage: videoUsage,
		},
		{
			start: parsedSessionCommand({
				description: t("help.artifacts.startRecordingSelectedTab"),
				timeoutExempt: true,
				options: z.object({ size: z.string().optional() }),
				plan: ({ options }) => {
					const size =
						options.size === undefined
							? undefined
							: parseVideoSize(options.size);
					if (options.size !== undefined && !size)
						throw new Error(t("help.artifacts.invalidSizeFormatExpectedWxhE"));
					return {
						run: ({ withPage, videoState, trace }) =>
							withPage(({ page }) =>
								startVideo(videoState, page, size, trace.capturesScreens),
							),
					};
				},
			}),
			stop: parsedContextCommand({
				description: t("help.artifacts.stopRecordingAndSaveWebmFile"),
				timeoutExempt: true,
				options: z.object({ out: callerPath().min(1).optional() }),
				run: ({ input, videoState }) =>
					stopVideo(videoState, input.options.out),
			}),
			status: inspectCommand({
				description: t("help.artifacts.showActiveVideoRecordingStatus"),
				run: ({ videoState }) => ({ ok: true, data: videoState.status() }),
			}),
			list: inspectCommand({
				description: t("help.artifacts.listSavedVideos"),
				run: ({ videoState, request }) =>
					listVideos(videoState.directory, request.json),
			}),
			clean: cleanCommand(
				VIDEO_ARTIFACT_KIND,
				({ videoState }) => videoState.directory,
				true,
			),
		},
	),
	record: commandGroup(
		{
			description: t("help.artifacts.recordBrowserInteractionsAsFlowJson"),
			usage: t("help.artifacts.sessionNameRecordSubcommandArgsSubcommands", {
				example: "{{base_url}}",
			}),
		},
		{
			start: parsedContextCommand({
				description: t("help.artifacts.startRecordingBrowserInteractions"),
				timeoutExempt: true,
				options: z.object({
					out: callerPath().min(1).optional(),
					name: z.string().trim().min(1).optional(),
				}),
				run: ({ record, request, withPage, input }) =>
					withPage(({ page, withPageLifetime, activeTabState }) =>
						record.start(
							page,
							{
								out: resolve(
									request.cwd ?? process.cwd(),
									input.options.out ?? "recording.flow.json",
								),
								name: input.options.name ?? "recorded-flow",
							},
							withPageLifetime,
							activeTabState.dialogs,
						),
					),
			}),
			stop: parsedContextCommand({
				description: t("help.artifacts.stopRecordingAndSaveFlowFile"),
				timeoutExempt: true,
				run: ({ record }) => record.stop(),
			}),
			pause: parsedContextCommand({
				description: t("help.artifacts.pauseEventCapture"),
				timeoutExempt: true,
				run: ({ record }) => record.pause(),
			}),
			resume: parsedContextCommand({
				description: t("help.artifacts.resumeEventCapture"),
				timeoutExempt: true,
				run: ({ record }) => record.resume(),
			}),
		},
	),
};
