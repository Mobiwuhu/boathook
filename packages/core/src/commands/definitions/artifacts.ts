import { resolve } from "node:path";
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
import { createReplay, listReplays } from "../replay.ts";
import { handleReport } from "../report.ts";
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
	type SessionInvocation,
} from "./definition.ts";

export const colorThreshold = z
	.number()
	.min(0)
	.max(1)
	.optional()
	.describe("Per-channel color tolerance from 0 to 1 (default 0.1)");

export const screenshotDiffCommand = parsedPageCommand({
	description: "Compare the current screenshot with a baseline image",
	usage:
		"boathook --session NAME diff screenshot --baseline FILE [--output PNG] [--threshold 0..1] [--full | --selector CSS_OR_REF]",
	keepsSnapshot: true,
	options: z
		.object({
			baseline: callerPath(),
			output: callerPath().optional(),
			threshold: colorThreshold,
			full: z.boolean().optional().describe("Compare the whole page"),
			selector: z
				.string()
				.min(1)
				.optional()
				.describe("Compare one element in the selected frame"),
		})
		.refine(
			({ full, selector }) => !full || !selector,
			"Choose --full or --selector.",
		),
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
		artifactDirectory(kind.plural),
	timeoutExempt?: boolean,
) {
	return parsedSessionCommand({
		description: `Delete saved ${kind.plural}`,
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
			description: "Capture and manage screenshots",
			usage: `boathook --session NAME screenshot take [--out PATH] [--full | --selector CSS_OR_REF] [--annotate]
boathook --session NAME screenshot list
boathook --session NAME screenshot count
boathook --session NAME screenshot clean [--older-than DURATION] [--dry-run]`,
		},
		{
			take: parsedPageCommand({
				description: "Take a screenshot and report measured pixel bounds",
				keepsSnapshot: true,
				usage:
					"boathook --session NAME screenshot take [--out PATH] [--full | --selector CSS_OR_REF] [--annotate]",
				options: z
					.object({
						out: callerPath().optional(),
						full: z
							.boolean()
							.optional()
							.describe("Capture the whole page (default viewport)"),
						selector: z
							.string()
							.min(1)
							.optional()
							.describe("Capture one element in the selected frame"),
						annotate: z
							.boolean()
							.optional()
							.describe(
								"Label the visible references from a fresh interactive snapshot",
							),
					})
					.refine(
						({ full, selector }) => !full || !selector,
						"Choose --full or --selector.",
					),
				run: ({
					environment,
					identity,
					request,
					config,
					target,
					input,
					signal,
					executionDeadline,
				}) =>
					handleScreenshot(
						{ capture: environment.capture, target },
						input.options,
						{
							identity,
							json: request.json,
							signal,
							deadline: executionDeadline,
							retention:
								config?.artifacts?.retention?.screenshots ??
								config?.artifacts?.retention?.default,
						},
					),
			}),
			list: inspectCommand({
				description: "List screenshots",
				run: ({ request }) => listScreenshots(request.json),
			}),
			count: inspectCommand({
				description: "Count screenshots",
				run: ({ request }) => countScreenshots(request.json),
			}),
			clean: cleanCommand(SCREENSHOT_ARTIFACT_KIND),
		},
	),
	pdf: parsedPageCommand({
		description: "Export page as PDF",
		usage: `boathook --session NAME pdf [--out <path>]

If no path given, saves to the session artifacts/exports directory with a timestamp.`,
		options: z.object({ out: callerPath().optional() }),

		run: ({ page, input }) => handlePdf(page, input.options.out),
	}),
	trace: commandGroup(
		{
			description: "Record, view, and manage Playwright traces",
			usage: `boathook --session NAME trace start [--screenshots] [--snapshots]   Start recording
boathook --session NAME trace stop [--out <path>]                   Stop and save trace
boathook --session NAME trace view [<path>] [--latest] [--port <n>] Open trace in viewer
boathook --session NAME trace list                                  List saved traces
boathook --session NAME trace clean [--older-than <duration>] [--dry-run]  Delete saved traces
boathook --session NAME trace status                                Check recording status

Flags:
  --screenshots   Capture screenshots during recording
  --snapshots     Capture DOM snapshots during recording
  --out <path>    Output path for trace file (default: the session artifacts/traces directory)
  --latest        View the most recent trace
  --port <n>      Serve trace viewer on a specific port
  --older-than    Delete only traces older than the given duration
  --dry-run       Preview cleanup candidates without deleting them`,
			timeoutExempt: true,
		},
		{
			start: parsedContextCommand({
				description: "Start recording a trace",
				options: z.object({
					screenshots: z.boolean().optional(),
					snapshots: z.boolean().optional(),
				}),
				run: ({ sessionContext, trace, input }) =>
					trace.start(sessionContext.tracing, input.options),
			}),
			stop: parsedContextCommand({
				description: "Stop recording and save the trace",
				options: z.object({ out: callerPath().optional() }),
				run: ({ sessionContext, trace, input }) =>
					trace.stop(sessionContext.tracing, input.options.out),
			}),
			status: parsedQueryCommand({
				description: "Read the last published trace recording state",
				run: traceStatus,
			}),
			list: inspectCommand({
				description: "List saved traces",
				run: ({ request }) => listTraces(undefined, request.json),
			}),
			view: parsedSessionCommand({
				description: "Open a saved trace in the viewer",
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
	report: parsedSessionCommand({
		description: "Generate an HTML QA report",
		usage: `boathook --session NAME report --out <path> [--title <title>] [--screenshots <dir>]

Flags:
  --out <path>          Output path for the HTML report (required)
  --title <title>       Report title (default: "boathook QA Report")
  --screenshots <dir>   Directory containing screenshots (default: the session artifacts/screenshots directory)`,
		options: z.object({
			out: callerPath().min(1).meta({ callerPath: true }),
			title: z.string().optional(),
			screenshots: callerPath().optional(),
		}),
		timeoutExempt: true,
		run: ({ input, signal }) => handleReport(input.options, signal),
	}),
	replay: commandGroup(
		{
			description: "Generate an interactive screenshot timeline",
			usage: `boathook --session NAME replay create [label] [--out <path>]     Generate replay from screenshots
boathook --session NAME replay list               List saved screenshot timelines

Embeds screenshots in modification-time order. Use Flow receipts for command results.

Flags:
  --out <path>   Output path for the HTML file (default: the session artifacts/replays directory)

Keyboard shortcuts in the viewer:
  ← / →          Navigate between screenshots
  Space           Auto-play / pause`,
			timeoutExempt: true,
		},
		{
			create: parsedSessionCommand({
				description: "Generate a screenshot timeline",
				args: z.object({ label: z.string().optional() }),
				options: z.object({ out: callerPath().optional() }),
				run: ({ input, signal }) =>
					createReplay(input.args.label, input.options.out, signal),
			}),
			list: inspectCommand({
				description: "List screenshot timelines",
				run: ({ request }) => listReplays(request.json),
			}),
		},
	),
	video: commandGroup(
		{
			description: "Record a tab as WebM and manage saved videos",
			usage: videoUsage,
		},
		{
			start: parsedSessionCommand({
				description: "Start recording the selected tab",
				timeoutExempt: true,
				options: z.object({ size: z.string().optional() }),
				plan: ({ options }) => {
					const size =
						options.size === undefined
							? undefined
							: parseVideoSize(options.size);
					if (options.size !== undefined && !size)
						throw new Error(
							"Invalid size format. Expected WxH (e.g. 1280x720).",
						);
					return {
						run: ({ withPage, videoState }) =>
							withPage(({ page }) => startVideo(videoState, page, size)),
					};
				},
			}),
			stop: parsedContextCommand({
				description: "Stop recording and save the WebM file",
				timeoutExempt: true,
				options: z.object({ out: callerPath().min(1).optional() }),
				run: ({ input, videoState }) =>
					stopVideo(videoState, input.options.out),
			}),
			status: inspectCommand({
				description: "Show the active video recording status",
				run: ({ videoState }) => ({ ok: true, data: videoState.status() }),
			}),
			list: inspectCommand({
				description: "List saved videos",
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
			description: "Record browser interactions as a flow JSON file",
			usage: `boathook --session NAME record <subcommand> [args]

Subcommands:
  start [--out file.flow.json] [--name "flow-name"]   Start recording interactions
  stop                                                    Stop recording and save flow JSON
  pause                                                   Pause event capture
  resume                                                  Resume event capture

Flags:
  --out <path>   Output file path (default: recording.flow.json)
  --name <name>     Flow name/description (default: recorded-flow)

Captures clicks, fills, selects, and navigations. Collapses rapid keystrokes
into single fill steps. Converts absolute URLs to {{base_url}} variables.

Examples:
  boathook --session NAME record start --out checkout.flow.json --name "checkout flow"
  boathook --session NAME record pause
  boathook --session NAME record resume
  boathook --session NAME record stop`,
		},
		{
			start: parsedContextCommand({
				description: "Start recording browser interactions",
				timeoutExempt: true,
				options: z.object({
					out: callerPath().min(1).optional(),
					name: z.string().trim().min(1).optional(),
				}),
				run: ({ record, request, withPage, input }) =>
					withPage(({ page, withPageLifetime }) =>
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
						),
					),
			}),
			stop: parsedContextCommand({
				description: "Stop recording and save the Flow file",
				timeoutExempt: true,
				run: ({ record }) => record.stop(),
			}),
			pause: parsedContextCommand({
				description: "Pause event capture",
				timeoutExempt: true,
				run: ({ record }) => record.pause(),
			}),
			resume: parsedContextCommand({
				description: "Resume event capture",
				timeoutExempt: true,
				run: ({ record }) => record.resume(),
			}),
		},
	),
};
