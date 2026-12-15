import { z } from "incur";
import { handleAuthState } from "../auth-state.ts";
import { clearCookies, getCookies, setCookie } from "../cookies.ts";
import { configureDialogs } from "../dialog.ts";
import { handleFrame } from "../frame.ts";
import { handleIntercept } from "../intercept.ts";
import { handleLogin } from "../login.ts";
import { handleStorage, type StorageType } from "../storage.ts";
import { tabCommands } from "../tab.ts";
import { handleThrottle, throttleArgs, throttleOptions } from "../throttle.ts";
import { inspectCommandTab, windowCommands } from "../windows.ts";
import { handleWipe } from "../wipe.ts";
import { clipboardCommands } from "./clipboard.ts";
import {
	argvActions,
	argvContextCommand,
	argvPageCommand,
	argvSessionPageCommand,
	callerPath,
	parsedContextCommand,
	parsedPageCommand,
	parsedQueryCommand,
	positionals,
	sessionCommandGroup,
} from "./definition.ts";

function storageCommands(type: StorageType) {
	const area = type === "local" ? "localStorage" : "sessionStorage";
	return sessionCommandGroup(
		{
			description: `Inspect and manage ${area}`,
			usage: `boathook --session NAME storage ${type} <get|set|clear>`,
		},
		{
			get: parsedPageCommand({
				content: { source: "page" },
				description:
					"Read a key or list the keys for the selected tab's top-level origin",
				syntax: "delimited",
				args: z.object({ key: z.string().optional() }),
				options: z.object({ values: z.boolean().default(false) }),
				keepsSnapshot: true,
				run: ({ page, input, request }) =>
					handleStorage(
						page,
						type,
						{ action: "get", ...input.args, ...input.options },
						request.json,
					),
			}),
			set: parsedPageCommand({
				description:
					"Store a value after confirming the selected tab's top-level origin",
				syntax: "delimited",
				args: z.object({ key: z.string(), value: z.string() }),
				options: z.object({
					origin: z.string(
						"Provide --origin with the selected tab’s HTTP(S) origin.",
					),
				}),
				plan: () => ({ exclusive: type === "local" }),
				keepsSnapshot: true,
				run: ({ page, input, request }) =>
					handleStorage(
						page,
						type,
						{ action: "set", ...input.args, ...input.options },
						request.json,
					),
			}),
			clear: parsedPageCommand({
				description:
					"Clear a key or this storage area after confirming the selected tab's top-level origin",
				syntax: "delimited",
				args: z.object({ key: z.string().optional() }),
				options: z.object({
					origin: z.string(
						"Provide --origin with the selected tab’s HTTP(S) origin.",
					),
					dryRun: z.boolean().default(false),
				}),
				plan: () => ({ exclusive: type === "local" }),
				keepsSnapshot: true,
				run: ({ page, input, request }) =>
					handleStorage(
						page,
						type,
						{ action: "clear", ...input.args, ...input.options },
						request.json,
					),
			}),
		},
	);
}

export const sessionCommands = {
	clipboard: clipboardCommands,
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
	window: windowCommands,
	inspect: inspectCommandTab,
	wipe: argvContextCommand({
		description: "Clear all session data",
		usage:
			"boathook --session NAME wipe\n\nClears cookies, localStorage, sessionStorage, extra tabs, buffers, and the session clipboard without stopping the daemon.",
		run: ({ clipboard, sessionContext, tabs, tabPage, signal }) => {
			delete clipboard.text;
			return handleWipe(sessionContext, tabs, tabPage, signal);
		},
	}),
	dialog: argvPageCommand({
		keepsSnapshot: true,
		description: "Handle native browser dialogs and set a tab’s dialog policy",
		usage: `boathook --session NAME dialog accept [text] [--dialog-id ID]  Accept pending dialog (optional input text)
boathook --session NAME dialog dismiss [--dialog-id ID]   Dismiss pending dialog
boathook --session NAME dialog status [--action-id ID]    Show the pending dialog or a handed-off action (terminal status for 60s)
boathook --session NAME dialog auto-accept        Automatically accept future dialogs on the selected tab
boathook --session NAME dialog auto-dismiss       Automatically dismiss future dialogs on the selected tab
boathook --session NAME dialog auto-off           Leave future dialogs open for manual reply (default)

Use --tab TAB to select the target. The policy applies to later alert, confirm, prompt and beforeunload dialogs in that tab.`,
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
			configureDialogs(
				activeTabState.dialogs,
				request,
				activeTabState.identity.id,
			),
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
		usage: `boathook --session NAME intercept add <pattern> [--status N] [--body data] [--content-type type] [--resource-type types] [--allow-origin origin]
boathook --session NAME intercept add <pattern> --abort [--resource-type types]
boathook --session NAME intercept remove <pattern>
boathook --session NAME intercept list
boathook --session NAME intercept clear

Flags:
  --status <N>            HTTP status code (default: 200)
  --body <data>           Response body (default: "")
  --content-type <type>   Content type (default: application/json)
  --abort                 Fail the request instead of fulfilling it
  --resource-type <list>  Comma-separated resource types, such as xhr,fetch
  --allow-origin <origin> Allow this exact HTTP(S) origin to read the mock

Examples:
  boathook --session NAME intercept add "**/api/users" --body '{"users":[]}'
  boathook --session NAME intercept add "**/analytics/**" --status 204
  boathook --session NAME intercept clear`,
		...argvActions({
			add: {
				args: positionals("pattern"),
				options: z.object({
					"--status": z.string().optional(),
					"--abort": z.boolean().optional(),
					"--resource-type": z.string().optional(),
					"--allow-origin": z.string().optional(),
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
	cookies: sessionCommandGroup(
		{
			description: "Inspect and manage cookies",
			usage: "boathook --session NAME cookies <get|set|clear>",
		},
		{
			get: parsedContextCommand({
				description: "Read cookie metadata across the session",
				options: z.object({ domain: z.string().min(1).optional() }),
				keepsSnapshot: true,
				run: ({ sessionContext, input, request }) =>
					getCookies(sessionContext, input.options.domain, request.json),
			}),
			set: parsedContextCommand({
				description: "Set a host-only cookie for the selected tab's origin",
				syntax: "delimited",
				args: z.object({ name: z.string(), value: z.string() }),
				options: z.object({
					url: z.string(
						"Provide --url with the selected tab’s HTTP(S) origin.",
					),
					path: z.string().optional(),
					expires: z.number().int().optional(),
					secure: z.boolean().default(false),
					httpOnly: z.boolean().default(false),
					sameSite: z.enum(["Strict", "Lax", "None"]).optional(),
				}),
				keepsSnapshot: true,
				run: ({ withPage, sessionContext, input, request }) =>
					withPage(({ page }) =>
						setCookie(
							sessionContext,
							page,
							input.args.name,
							input.args.value,
							input.options,
							request.json,
						),
					),
			}),
			clear: parsedContextCommand({
				description:
					"Delete unpartitioned host-only cookies for the selected tab's origin",
				options: z.object({
					url: z.string(
						"Provide --url with the selected tab’s HTTP(S) origin.",
					),
					path: z.string().optional(),
					name: z.string().min(1).optional(),
				}),
				keepsSnapshot: true,
				run: ({ withPage, sessionContext, input, request }) =>
					withPage(({ page }) =>
						clearCookies(sessionContext, page, input.options, request.json),
					),
			}),
		},
	),
	storage: sessionCommandGroup(
		{
			description: "Inspect and manage Web Storage",
			usage: "boathook --session NAME storage <local|session> <get|set|clear>",
		},
		{ local: storageCommands("local"), session: storageCommands("session") },
	),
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
