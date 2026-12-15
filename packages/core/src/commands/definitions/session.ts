import { z } from "incur";
import { handleAuthState } from "../auth-state.ts";
import { handleCookies } from "../cookies.ts";
import { configureDialogs } from "../dialog.ts";
import { handleFrame } from "../frame.ts";
import { handleIntercept } from "../intercept.ts";
import { handleLogin } from "../login.ts";
import { handleStorage } from "../storage.ts";
import { tabCommands } from "../tab.ts";
import { handleThrottle, throttleArgs, throttleOptions } from "../throttle.ts";
import { handleWipe } from "../wipe.ts";
import {
	argvActions,
	argvContextCommand,
	argvPageCommand,
	argvSessionPageCommand,
	callerPath,
	parsedPageCommand,
	parsedQueryCommand,
	positionals,
} from "./definition.ts";

export const sessionCommands = {
	"auth-state": argvSessionPageCommand({
		description: "Save or load auth state",
		usage: `boathook --session NAME auth-state save <path>   Save cookies and localStorage to file
boathook --session NAME auth-state load <path>   Load cookies and localStorage from file`,
		...argvActions({
			save: { args: z.object({ path: callerPath() }) },
			load: { args: z.object({ path: callerPath() }) },
		}),
		run: ({ page, request, sessionContext }) =>
			handleAuthState(sessionContext, page, request.args),
	}),
	login: argvPageCommand({
		description: "Log in using configured environment",
		usage: `boathook --session NAME login --env <environment>

Flags:
  --env <environment>   Required. Environment name from the session configuration

Set the credential variables and BOATHOOK_TRUST_PROJECT_CONFIG=1 when starting the session.`,
		options: z.object({ "--env": z.string() }),

		run: ({ page, request, config, environment }) =>
			handleLogin(config, page, request.args, environment.saveImage),
	}),
	tab: tabCommands,
	wipe: argvContextCommand({
		description: "Clear all session data",
		usage:
			"boathook --session NAME wipe\n\nClears cookies, localStorage, sessionStorage, extra tabs, and buffers without stopping the daemon.",
		run: ({ sessionContext, tabs, tabPage, signal }) =>
			handleWipe(sessionContext, tabs, tabPage, signal),
	}),
	dialog: argvPageCommand({
		keepsSnapshot: true,
		description: "Handle browser dialogs (alert, confirm, prompt)",
		usage: `boathook --session NAME dialog accept [text] [--dialog-id ID]  Accept pending dialog (optional input text)
boathook --session NAME dialog dismiss [--dialog-id ID]   Dismiss pending dialog
boathook --session NAME dialog status [--action-id ID]    Show the pending dialog or a handed-off action (terminal status for 60s)
boathook --session NAME dialog auto-accept        Automatically accept all future dialogs
boathook --session NAME dialog auto-dismiss       Automatically dismiss all future dialogs
boathook --session NAME dialog auto-off           Disable auto-mode (queue dialogs)`,
		...argvActions({
			accept: {
				args: positionals("text?"),
				options: z.object({ "--dialog-id": z.string().optional() }),
			},
			dismiss: { options: z.object({ "--dialog-id": z.string().optional() }) },
			status: { options: z.object({ "--action-id": z.string().optional() }) },
			"auto-accept": {},
			"auto-dismiss": {},
			"auto-off": {},
		}),
		run: ({ request, activeTabState }) =>
			configureDialogs(activeTabState.dialogs, request.args),
	}),
	frame: argvPageCommand({
		description: "Select a document for DOM commands in this tab",
		keepsSnapshot: true,
		usage: `boathook --session NAME frame list                 List all frames
boathook --session NAME frame switch <target|--selector CSS>  Use an index, name, URL substring or a child frame selector
boathook --session NAME frame main                Return to the main document`,
		...argvActions({
			list: { inspectPage: ({ listFrames }) => listFrames() },
			switch: {
				args: positionals("target?"),
				options: z.object({ "--selector": z.string().min(1).optional() }),
			},
			main: {},
		}),
		run: ({ page, request, activeTabState }) =>
			handleFrame(page, request.args, activeTabState, request.json),
	}),
	intercept: argvPageCommand({
		description: "Mock or block network requests",
		usage: `boathook --session NAME intercept add <pattern> [--status N] [--body data] [--content-type type]
boathook --session NAME intercept remove <pattern>
boathook --session NAME intercept list
boathook --session NAME intercept clear

Flags:
  --status <N>            HTTP status code (default: 200)
  --body <data>           Response body (default: "")
  --content-type <type>   Content type (default: application/json)

Examples:
  boathook --session NAME intercept add "**/api/users" --body '{"users":[]}'
  boathook --session NAME intercept add "**/analytics/**" --status 204
  boathook --session NAME intercept clear`,
		...argvActions({
			add: {
				args: positionals("pattern"),
				options: z.object({
					"--status": z.string().optional(),
					"--body": z.string().optional(),
					"--content-type": z.string().optional(),
				}),
			},
			remove: { args: positionals("pattern") },
			list: { inspectPage: ({ listIntercepts }) => listIntercepts() },
			clear: {},
		}),
		run: ({ page, request, activeTabState, withPageLifetime }) =>
			withPageLifetime(() =>
				handleIntercept(
					{ page, interceptState: activeTabState.interceptState },
					request.args,
					request.json,
				),
			),
	}),
	cookies: argvContextCommand({
		description: "Inspect browser cookies",
		usage: `boathook [--json] --session NAME cookies [--domain <domain>]

Flags:
  --domain <domain>   Filter cookies by domain substring
  --json (global)  Output as JSON`,
		options: z.object({ "--domain": z.string().optional() }),

		keepsSnapshot: true,
		run: ({ request, sessionContext }) =>
			handleCookies(sessionContext, request.args, {
				json: request.json,
			}),
	}),
	storage: argvPageCommand({
		description: "Inspect localStorage or sessionStorage",
		usage: `boathook [--json] --session NAME storage local      Show localStorage entries
boathook [--json] --session NAME storage session  Show sessionStorage entries

Flags:
  --json (global)  Output as JSON`,
		...argvActions({ local: {}, session: {} }),
		keepsSnapshot: true,
		run: ({ page, request }) =>
			handleStorage(page, request.args, {
				json: request.json,
			}),
	}),
	throttle: parsedPageCommand({
		keepsSnapshot: true,
		description:
			"Throttle this tab until disabled or closed, including after offline mode",
		usage: `boathook --session NAME throttle <preset|off|status>
boathook --session NAME throttle [--download KB/s] [--upload KB/s] [--latency ms]

Presets:
  slow-3g   50 KB/s ↓, 25 KB/s ↑, 2000ms latency
  3g        187 KB/s ↓, 75 KB/s ↑, 400ms latency
  4g        1500 KB/s ↓, 750 KB/s ↑, 60ms latency
  wifi      3750 KB/s ↓, 1500 KB/s ↑, 20ms latency
  cable     6250 KB/s ↓, 3125 KB/s ↑, 5ms latency

Subcommands:
  boathook --session NAME throttle <preset>         Apply a named preset
  boathook --session NAME throttle off              Disable throttling
  boathook --session NAME throttle status           Show current throttle settings
  boathook --session NAME throttle --download 200 --upload 50 --latency 100   Custom values (KB/s)

Flags:
  --download <KB/s>   Download throughput in KB/s (default: 500)
  --upload <KB/s>     Upload throughput in KB/s (default: 100)
  --latency <ms>      Added latency in ms (default: 0)

Examples:
  boathook --session NAME throttle 3g
  boathook --session NAME throttle slow-3g
  boathook --session NAME throttle --download 100 --upload 50 --latency 500
  boathook --session NAME throttle off`,
		args: throttleArgs,
		options: throttleOptions,
		run: ({ environment, input, request }) =>
			handleThrottle(
				environment,
				input.args.preset,
				input.options,
				request.json,
			),
	}),
	offline: argvContextCommand({
		keepsSnapshot: true,
		description: "Set offline mode for the session",
		usage: `boathook --session NAME offline <on|off>

Applies to open pages and new tabs until disabled or the session stops.
Restoring connectivity preserves each tab’s throttle. Cached content may still load.

Examples:
  boathook --session NAME offline on     Enable offline mode
  boathook --session NAME offline off    Disable offline mode`,
		...argvActions({ on: {}, off: {} }),
		run: async ({ setOffline, request }) => {
			await setOffline(request.args[0] === "on");
			return { ok: true, data: `Offline mode: ${request.args[0]}` };
		},
	}),
	status: parsedQueryCommand({
		description: "Inspect a running session",
		usage: "boathook session status NAME",
		run: async ({ readStatus }) =>
			readStatus
				? readStatus()
				: { ok: false as const, error: "Session status is unavailable." },
	}),
};
