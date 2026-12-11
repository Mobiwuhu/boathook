import { z } from "incur";
import { handleDocCapture } from "../doc-capture.ts";
import { handlePdf } from "../pdf.ts";
import { handleRecord } from "../record/handler.ts";
import { handleReplay } from "../replay.ts";
import { handleReport } from "../report.ts";
import { handleScreenshot } from "../screenshot.ts";
import { handleScreenshots } from "../screenshots.ts";
import { handleTrace } from "../trace.ts";
import { handleVideo } from "../video.ts";
import {
	argvPageCommand,
	argvSessionCommand,
	argvSessionPageCommand,
	callerPath,
	positionals,
} from "./definition.ts";

export const artifactsCommands = {
	screenshot: argvPageCommand({
		description: "Take a screenshot",
		usage: `boathook --session NAME screenshot [path] [--viewport] [--selector <css-selector>] [--diff <baseline>] [--threshold <n>]

Flags:
  --viewport              Screenshot only the viewport (not full page)
  --selector <selector>   Screenshot only the element matching the selector
  --diff <baseline.png>   Compare against a baseline image and produce a diff image + similarity score
  --threshold <n>         Per-channel diff threshold (0-255, default: 10). Pixels with all channel diffs below this are considered identical.

If no path is given, saves to the session artifacts/screenshots directory with a timestamp.
With --diff, outputs similarity percentage, diff pixel count, and path to the diff image.`,
		args: z.object({ path: callerPath().optional() }),
		options: z.object({
			"--viewport": z.boolean().optional(),
			"--selector": z.string().optional(),
			"--diff": callerPath().optional(),
			"--threshold": z.string().optional(),
		}),

		run: ({ page, request, config }) =>
			handleScreenshot(page, request.args, {
				retention:
					config?.artifacts?.retention?.screenshots ??
					config?.artifacts?.retention?.default,
			}),
	}),
	pdf: argvPageCommand({
		description: "Export page as PDF",
		usage: `boathook --session NAME pdf [path]

If no path given, saves to the session artifacts/exports directory with a timestamp.`,
		args: z.object({ path: callerPath().optional() }),

		run: ({ page, request }) => handlePdf(page, request.args),
	}),
	trace: argvSessionCommand({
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
		args: z.object({
			action: z.string(),
			target: callerPath("view").optional(),
		}),
		options: z.object({
			"--screenshots": z.boolean().optional(),
			"--snapshots": z.boolean().optional(),
			"--out": callerPath("stop").optional(),
			"--port": z.string().optional(),
			"--latest": z.boolean().optional(),
			"--older-than": z.string().optional(),
			"--dry-run": z.boolean().optional(),
		}),

		subcommands: ["start", "stop", "status", "list", "view", "clean"],
		timeoutExempt: true,
		run: ({ request, sessionContext, config, getTraceState }) =>
			handleTrace(sessionContext, getTraceState(sessionContext), request.args, {
				retention:
					config?.artifacts?.retention?.traces ??
					config?.artifacts?.retention?.default,
			}),
	}),
	screenshots: argvSessionCommand({
		description: "Manage screenshot files",
		usage: `boathook --session NAME screenshots list                    List all screenshots
boathook --session NAME screenshots clean [--older-than <duration>] [--dry-run]   Delete screenshots
boathook --session NAME screenshots count                  Show count and total size

Flags:
  --older-than <duration>   Only delete screenshots older than duration (e.g. 7d, 24h, 30m)
  --dry-run                 Show what would be deleted without removing files

Automatic retention can also be set in the session configuration:
  "artifacts": { "retention": { "screenshots": "7d" } }`,
		args: positionals("action?", "target?"),
		options: z.object({
			"--older-than": z.string().optional(),
			"--dry-run": z.boolean().optional(),
		}),

		subcommands: ["list", "clean", "count"],
		timeoutExempt: true,
		run: ({ request }) => handleScreenshots(request.args),
	}),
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
	replay: argvSessionCommand({
		description: "Generate interactive session replay HTML",
		usage: `boathook --session NAME replay [--out <path>]     Generate replay from screenshots
boathook --session NAME replay list               List available replay recordings

Generates a standalone HTML page with an interactive timeline of the session,
including embedded screenshots, navigation controls, and keyboard shortcuts.

Flags:
  --out <path>   Output path for the HTML file (default: the session artifacts/replays directory)

Keyboard shortcuts in the viewer:
  ← / →          Navigate between events
  Space           Auto-play / pause`,
		options: z.object({ "--out": callerPath().optional() }),

		timeoutExempt: true,
		run: ({ request }) => handleReplay(request.args),
	}),
	video: argvSessionPageCommand({
		description: "Record browser session as video",
		usage: `boathook --session NAME video start [--size <WxH>]               Start recording the active tab
boathook --session NAME video stop [--out <path>]                 Stop and save the video file
boathook --session NAME video status                              Check recording status
boathook --session NAME video list                                List saved videos
boathook --session NAME video clean [--older-than <duration>] [--dry-run]  Delete saved videos

Flags:
  --size <WxH>   Video resolution (default: current viewport or 1280x720)
  --out <path>   Output path for the video file (default: the session artifacts/videos directory)
  --older-than   Delete only videos older than the given duration
  --dry-run      Preview cleanup candidates without deleting them

When recording starts, a new browser context is created with video capture
enabled. Cookies are copied from the current session. The recording page
replaces the selected tab and captures subsequent activity in that tab.

On stop, the video is saved as WebM and the original page is restored.`,
		args: positionals("action", "target?"),
		options: z.object({
			"--size": z.string().optional(),
			"--out": callerPath("stop").optional(),
			"--older-than": z.string().optional(),
			"--dry-run": z.boolean().optional(),
		}),

		subcommands: ["start", "stop", "status", "list", "clean"],
		timeoutExempt: true,
		run: ({
			request,
			page,
			activeTabState,
			sessionContext,
			config,
			videoState,
			managedTabs,
			stealthOpts,
			proxyConfig,
		}) =>
			handleVideo(sessionContext, videoState, page, request.args, {
				replacePage: (replacement) =>
					managedTabs.replacePage(activeTabState, replacement),
				stealthOpts: stealthOpts
					? { userAgent: stealthOpts.userAgent }
					: undefined,
				proxyConfig,
				retention:
					config?.artifacts?.retention?.videos ??
					config?.artifacts?.retention?.default,
			}),
	}),
	record: argvSessionPageCommand({
		description: "Record browser interactions as a flow JSON file",
		usage: `boathook --session NAME record <subcommand> [args]

Subcommands:
  start [--output file.flow.json] [--name "flow-name"]   Start recording interactions
  stop                                                    Stop recording and save flow JSON
  pause                                                   Pause event capture
  resume                                                  Resume event capture

Flags:
  --output <path>   Output file path (default: recording.flow.json)
  --name <name>     Flow name/description (default: recorded-flow)

Captures clicks, fills, selects, and navigations. Collapses rapid keystrokes
into single fill steps. Converts absolute URLs to {{base_url}} variables.

Examples:
  boathook --session NAME record start --output checkout.flow.json --name "checkout flow"
  boathook --session NAME record pause
  boathook --session NAME record resume
  boathook --session NAME record stop`,
		args: positionals("action", "operands*"),
		options: z.object({
			"--output": callerPath("start").optional(),
			"--name": z.string().optional(),
		}),

		subcommands: ["start", "stop", "pause", "resume"],
		timeoutExempt: true,
		run: ({ page, request }) => handleRecord(page, request.args),
	}),
	"doc-capture": argvPageCommand({
		description: "Capture annotated screenshots for documentation",
		usage: `boathook --session NAME doc-capture --flow <flow.json> --output <dir> [--markdown <file>] [--update]

Flags:
  --flow <path>        Doc-capture flow file
  --output <dir>       Output directory for screenshots
  --markdown <file>    Generate markdown with image references
  --update             Only overwrite changed screenshots
  --var key=value      Pass variables to flow`,
		options: z.object({
			"--flow": callerPath().optional(),
			"--output": callerPath().optional(),
			"--markdown": callerPath().optional(),
			"--update": z.boolean().optional(),
			"--var": z.array(z.string()).optional(),
		}),

		run: ({ page, request }) =>
			handleDocCapture(page, request.args, {
				json: request.json,
			}),
	}),
};
