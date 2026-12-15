import { z } from "incur";
import { handleScreenshotDiff } from "../diff-screenshot.ts";
import { handleDocCapture } from "../doc-capture.ts";
import { handlePdf } from "../pdf.ts";
import { traceStatus } from "../queries.ts";
import { handleReplay } from "../replay.ts";
import { handleReport } from "../report.ts";
import { handleScreenshot } from "../screenshot.ts";
import { handleScreenshots } from "../screenshots.ts";
import { cleanTraces, listTraces, viewTrace } from "../trace.ts";
import { handleVideo, listVideos, videoUsage } from "../video.ts";
import {
	argvActions,
	argvContextCommand,
	argvPageCommand,
	argvSessionCommand,
	callerPath,
	inspectCommand,
	parsedContextCommand,
	parsedPageCommand,
	parsedQueryCommand,
	parsedSessionCommand,
	positionals,
	sessionCommandGroup,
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

export const artifactsCommands = {
	screenshot: sessionCommandGroup(
		{
			description: "Capture and manage screenshots",
			usage: `boathook --session NAME screenshot take [--out PATH] [--full | --selector CSS_OR_REF] [--annotate] [--if-changed]
boathook --session NAME screenshot list
boathook --session NAME screenshot count
boathook --session NAME screenshot clean [--older-than DURATION] [--dry-run]`,
		},
		{
			take: parsedPageCommand({
				description: "Take a screenshot and report measured pixel bounds",
				keepsSnapshot: true,
				usage:
					"boathook --session NAME screenshot take [--out PATH] [--full | --selector CSS_OR_REF] [--annotate] [--if-changed] [--threshold 0..1] [--screenshot-format png|jpeg] [--screenshot-quality 0..100]",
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
						ifChanged: z
							.boolean()
							.optional()
							.describe(
								"Skip writing unchanged pixels for the same document and capture bounds",
							),
						threshold: z
							.number()
							.min(0)
							.max(1)
							.optional()
							.describe(
								"Largest changed-pixel ratio to skip (implies --if-changed)",
							),
						screenshotFormat: z
							.enum(["png", "jpeg"])
							.optional()
							.describe(
								"Image encoding (default PNG or from the output extension)",
							),
						screenshotQuality: z
							.number()
							.int()
							.min(0)
							.max(100)
							.optional()
							.describe("JPEG quality"),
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
				run: ({ request }) =>
					handleScreenshots(["list"], undefined, request.json),
			}),
			count: inspectCommand({
				description: "Count screenshots",
				run: ({ request }) =>
					handleScreenshots(["count"], undefined, request.json),
			}),
			clean: argvSessionCommand({
				description: "Delete saved screenshots",
				options: z.object({
					"--older-than": z.string().optional(),
					"--dry-run": z.boolean().optional(),
				}),
				run: ({ request }) =>
					handleScreenshots(
						["clean", ...request.args],
						undefined,
						request.json,
					),
			}),
		},
	),
	pdf: argvPageCommand({
		description: "Export page as PDF",
		usage: `boathook --session NAME pdf [--out <path>]

If no path given, saves to the session artifacts/exports directory with a timestamp.`,
		options: z.object({ "--out": callerPath().optional() }),

		run: ({ page, request }) => handlePdf(page, request.args),
	}),
	trace: sessionCommandGroup(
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
			clean: argvSessionCommand({
				description: "Delete saved traces",
				options: z.object({
					"--older-than": z.string().optional(),
					"--dry-run": z.boolean().optional(),
				}),
				run: ({ request }) =>
					cleanTraces(request.args, undefined, request.json),
			}),
		},
	),
	report: argvSessionCommand({
		description: "Generate an HTML QA report",
		usage: `boathook --session NAME report --out <path> [--title <title>] [--screenshots <dir>]

Flags:
  --out <path>          Output path for the HTML report (required)
  --title <title>       Report title (default: "boathook QA Report")
  --screenshots <dir>   Directory containing screenshots (default: the session artifacts/screenshots directory)`,
		options: z.object({
			"--out": callerPath().optional(),
			"--title": z.string().optional(),
			"--screenshots": callerPath().optional(),
		}),

		timeoutExempt: true,
		run: ({ request }) => handleReport(request.args),
	}),
	replay: sessionCommandGroup(
		{
			description: "Generate interactive session replay HTML",
			usage: `boathook --session NAME replay create [label] [--out <path>]     Generate replay from screenshots
boathook --session NAME replay list               List available replay recordings

Generates a standalone HTML page with an interactive timeline of the session,
including embedded screenshots, navigation controls, and keyboard shortcuts.

Flags:
  --out <path>   Output path for the HTML file (default: the session artifacts/replays directory)

Keyboard shortcuts in the viewer:
  ← / →          Navigate between events
  Space           Auto-play / pause`,
			timeoutExempt: true,
		},
		{
			create: argvSessionCommand({
				description: "Generate replay HTML",
				args: positionals("label?"),
				options: z.object({ "--out": callerPath().optional() }),
				run: ({ request }) => handleReplay(["create", ...request.args]),
			}),
			list: inspectCommand({
				description: "List replays",
				run: ({ request }) => handleReplay(["list"], request.json),
			}),
		},
	),
	video: argvSessionCommand({
		description: "Record a tab as WebM and manage saved videos",
		usage: videoUsage,
		...argvActions({
			start: { options: z.object({ "--size": z.string().optional() }) },
			stop: { options: z.object({ "--out": callerPath().optional() }) },
			status: {
				inspect: ({ videoState }) => ({ ok: true, data: videoState.status() }),
			},
			list: {
				inspect: ({ videoState, request }) =>
					listVideos(videoState.directory, request.json),
			},
			clean: {
				options: z.object({
					"--older-than": z.string().optional(),
					"--dry-run": z.boolean().optional(),
				}),
			},
		}),
		timeoutExempt: true,
		run: ({ request, videoState, withPage, withContext }) =>
			handleVideo(videoState, request.args, {
				json: request.json,
				withPage: (run) => withPage(({ page }) => run(page)),
				withContext,
			}),
	}),
	record: argvContextCommand({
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
		...argvActions({
			start: {
				options: z.object({
					"--out": callerPath().optional(),
					"--name": z.string().optional(),
				}),
			},
			stop: {},
			pause: {},
			resume: {},
		}),
		timeoutExempt: true,
		run: ({ record, request, withPage }) =>
			record(request.args, (run) =>
				withPage(({ page, withPageLifetime }) => run(page, withPageLifetime)),
			),
	}),
	"doc-capture": argvPageCommand({
		inputUse: "unheld",
		description: "Capture annotated screenshots for documentation",
		usage: `boathook --session NAME doc-capture --flow <flow.json> --out <dir> [--markdown <file>] [--update]

Flags:
  --flow <path>        Doc-capture flow file
  --out <dir>       Output directory for screenshots
  --markdown <file>    Generate markdown with image references
  --update             Only overwrite changed screenshots
  --var key=value      Pass variables to flow`,
		options: z.object({
			"--flow": callerPath().optional(),
			"--out": callerPath().optional(),
			"--markdown": callerPath().optional(),
			"--update": z.boolean().optional(),
			"--var": z.array(z.string()).optional(),
		}),

		run: ({ page, request, environment }) =>
			handleDocCapture(page, request.args, environment.saveImage, {
				json: request.json,
			}),
	}),
};
