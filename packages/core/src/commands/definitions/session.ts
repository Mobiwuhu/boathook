import { z } from "incur";
import { loadAuthState, saveAuthState } from "../auth-state.ts";
import {
	clearCookies,
	cookieName,
	cookiePath,
	cookieValue,
	getCookies,
	setCookie,
} from "../cookies.ts";
import { configureDialogs } from "../dialog.ts";
import { listFrames, prepareFrameTarget, selectFrame } from "../frame.ts";
import {
	addInterceptRule,
	clearInterceptRules,
	listInterceptRules,
	prepareInterceptRule,
	removeInterceptRule,
	validInterceptPattern,
} from "../intercept.ts";
import { handleLogin } from "../login.ts";
import { handleStorage, type StorageType } from "../storage.ts";
import { tabCommands } from "../tab.ts";
import {
	handleThrottle,
	resolveThrottle,
	throttleArgs,
	throttleOptions,
} from "../throttle.ts";
import { httpOrigin } from "../web-origin.ts";
import { clipboardCommands } from "./clipboard.ts";
import {
	commandGroup,
	dialogControl,
	parsedContextCommand,
	parsedPageCommand,
	parsedQueryCommand,
	readPage,
} from "./definition.ts";

const storageOrigin = z
	.string("Provide --origin with the selected tab’s HTTP(S) origin.")
	.refine(
		(value) => !!httpOrigin(value),
		"--origin must be an HTTP(S) origin.",
	);
const cookieOrigin = z
	.string("Provide --url with the selected tab’s HTTP(S) origin.")
	.refine((value) => !!httpOrigin(value), "--url must be an HTTP(S) origin.");
const interceptPattern = z
	.string()
	.refine(validInterceptPattern, "Expected a non-empty, valid URL pattern.");
const cookieOptions = z.object({
	url: cookieOrigin,
	path: cookiePath.optional(),
});

function storageCommands(type: StorageType) {
	const area = type === "local" ? "localStorage" : "sessionStorage";
	return commandGroup(
		{
			description: `Inspect and manage ${area}`,
			usage: `boathook --session NAME storage ${type} <get|set|clear>`,
		},
		{
			get: parsedPageCommand({
				behavior: readPage,
				description:
					"Read a key or list the keys for the selected tab's top-level origin",
				syntax: "delimited",
				args: z.object({ key: z.string().optional() }),
				options: z.object({ values: z.boolean().default(false) }),
				run: ({ page, input, request }) =>
					handleStorage(
						page,
						type,
						{ action: "get", ...input.args, ...input.options },
						request.json,
					),
			}),
			set: parsedPageCommand({
				behavior: readPage,
				description:
					"Store a value after confirming the selected tab's top-level origin",
				syntax: "delimited",
				args: z.object({ key: z.string(), value: z.string() }),
				options: z.object({ origin: storageOrigin }),
				plan: ({ args, options }) => {
					const origin = new URL(options.origin).origin;
					return {
						exclusive: type === "local",
						run: ({ page, request }) =>
							handleStorage(
								page,
								type,
								{ action: "set", ...args, origin },
								request.json,
							),
					};
				},
			}),
			clear: parsedPageCommand({
				behavior: readPage,
				description:
					"Clear a key or this storage area after confirming the selected tab's top-level origin",
				syntax: "delimited",
				args: z.object({ key: z.string().optional() }),
				options: z.object({
					origin: storageOrigin,
					dryRun: z.boolean().default(false),
				}),
				plan: ({ args, options }) => {
					const origin = new URL(options.origin).origin;
					return {
						exclusive: type === "local",
						run: ({ page, request }) =>
							handleStorage(
								page,
								type,
								{ action: "clear", ...args, origin, dryRun: options.dryRun },
								request.json,
							),
					};
				},
			}),
		},
	);
}

const authPath = z.object({
	path: z
		.string("Provide an auth-state path.")
		.min(1)
		.meta({ callerPath: true }),
});
const dialogId = z.object({ dialogId: z.string().min(1).optional() });
function dialogPolicy(
	mode: "accept" | "dismiss" | "none",
	description: string,
) {
	return parsedPageCommand({
		behavior: readPage,
		description,
		run: ({ activeTabState, request }) =>
			configureDialogs(
				activeTabState.dialogs,
				mode,
				request.json,
				activeTabState.identity.id,
			),
	});
}
function offlineMode(offline: boolean) {
	return parsedContextCommand({
		description: offline
			? "Disconnect this session"
			: "Restore connectivity in this session",
		keepsSnapshot: true,
		run: async ({ setOffline }) => {
			await setOffline(offline);
			return {
				ok: true,
				data: offline ? "Offline mode: on" : "Offline mode: off",
			};
		},
	});
}
export const sessionCommands = {
	clipboard: clipboardCommands,
	"auth-state": commandGroup(
		{
			description: "Save or load auth state",
			usage: "boathook --session NAME auth-state <save|load> <path>",
		},
		{
			save: parsedContextCommand({
				description: "Save cookies and localStorage to a file",
				args: authPath,
				run: ({ sessionContext, input }) =>
					saveAuthState(sessionContext, input.args.path),
			}),
			load: parsedContextCommand({
				description: "Load cookies and localStorage from a file",
				args: authPath,
				run: (context) =>
					context.withPage(({ page }) =>
						loadAuthState(context, page, context.input.args.path),
					),
			}),
		},
	),
	login: parsedPageCommand({
		behavior: { effect: "invalidate", inputUse: "unheld" },
		description: "Log in using configured environment",
		usage: `boathook --session NAME login --env <environment>

Flags:
  --env <environment>   Required. Environment name from the session configuration

Set the credential variables and BOATHOOK_TRUST_PROJECT_CONFIG=1 when starting the session.`,
		options: z.object({
			env: z.string("Provide --env.").trim().min(1, "Provide --env."),
		}),

		run: ({ page, input, config, environment }) =>
			handleLogin(config, page, input.options.env, environment.saveImage),
	}),
	tab: tabCommands,

	dialog: commandGroup(
		{
			description:
				"Handle native browser dialogs and set a tab’s dialog policy",
			usage: `boathook --session NAME dialog accept [text] [--dialog-id ID]  Accept pending dialog (optional input text)
boathook --session NAME dialog dismiss [--dialog-id ID]   Dismiss pending dialog
boathook --session NAME dialog status [--action-id ID]    Show the pending dialog or a handed-off action (terminal status for 60s)
boathook --session NAME dialog auto-accept        Automatically accept future dialogs on the selected tab
boathook --session NAME dialog auto-dismiss       Automatically dismiss future dialogs on the selected tab
boathook --session NAME dialog auto-off           Leave future dialogs open for manual reply (default)

Use --tab TAB to select the target. The policy applies to later alert, confirm, prompt and beforeunload dialogs in that tab.`,
		},
		{
			accept: dialogControl({
				description: "Accept the pending dialog",
				args: z.object({ text: z.string().optional() }),
				options: dialogId,
				reply: ({ args, options }) => ({
					action: "accept",
					...args,
					...options,
				}),
			}),
			dismiss: dialogControl({
				description: "Dismiss the pending dialog",
				options: dialogId,
				reply: ({ options }) => ({ action: "dismiss", ...options }),
			}),
			status: dialogControl({
				description: "Inspect the pending dialog or a handed-off action",
				options: z.object({ actionId: z.string().min(1).optional() }),
				reply: ({ options }) => ({ action: "status", ...options }),
			}),
			"auto-accept": dialogPolicy(
				"accept",
				"Accept future dialogs on this tab",
			),
			"auto-dismiss": dialogPolicy(
				"dismiss",
				"Dismiss future dialogs on this tab",
			),
			"auto-off": dialogPolicy("none", "Wait for manual replies on this tab"),
		},
	),
	frame: commandGroup(
		{
			description: "Select a document for DOM commands in this tab",
			usage: `boathook --session NAME frame list                 List all frames
boathook --session NAME frame switch <target|--selector CSS>  Use an index, name, URL substring or a child frame selector
boathook --session NAME frame main                Return to the main document`,
		},
		{
			list: parsedPageCommand({
				behavior: readPage,
				description: "List all frames",
				plan: () => ({ inspection: true }),
				run: ({ page, activeTabState, request }) =>
					listFrames(page, activeTabState, request.json),
			}),
			switch: parsedPageCommand({
				behavior: readPage,
				description:
					"Select a frame by index, name, URL substring or CSS selector",
				args: z.object({ target: z.string().optional() }),
				options: z.object({ selector: z.string().optional() }),
				plan: ({ args, options }) => {
					const selection = prepareFrameTarget(args.target, options.selector);
					return {
						run: ({ page, activeTabState }) =>
							selectFrame(page, activeTabState, selection),
					};
				},
			}),
			main: parsedPageCommand({
				behavior: readPage,
				description: "Return to the main document",
				run: ({ page, activeTabState }) => selectFrame(page, activeTabState),
			}),
		},
	),
	intercept: commandGroup(
		{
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
		},
		{
			add: parsedPageCommand({
				behavior: { effect: "invalidate" },
				description: "Mock or block requests matching a URL pattern",
				args: z.object({ pattern: interceptPattern }),
				options: z.object({
					status: z.string().optional(),
					abort: z.boolean().optional(),
					resourceType: z.string().optional(),
					allowOrigin: z.string().optional(),
					body: z.string().optional(),
					contentType: z.string().optional(),
				}),
				plan: ({ args, options }) => {
					const rule = prepareInterceptRule(options);
					return {
						run: ({ page, activeTabState, withPageLifetime }) =>
							withPageLifetime(() =>
								addInterceptRule(
									{ page, interceptState: activeTabState.interceptState },
									args.pattern,
									rule,
								),
							),
					};
				},
			}),
			remove: parsedPageCommand({
				behavior: { effect: "invalidate" },
				description: "Remove the rule for a URL pattern",
				args: z.object({ pattern: interceptPattern }),
				run: ({ page, activeTabState, withPageLifetime, input: { args } }) =>
					withPageLifetime(() =>
						removeInterceptRule(
							{ page, interceptState: activeTabState.interceptState },
							args.pattern,
						),
					),
			}),
			list: parsedPageCommand({
				behavior: readPage,
				description: "List interception rules in this tab",
				plan: () => ({ inspection: true }),
				run: ({ activeTabState, request }) =>
					listInterceptRules(activeTabState.interceptState, request.json),
			}),
			clear: parsedPageCommand({
				behavior: { effect: "invalidate" },
				description: "Remove all interception rules in this tab",
				run: ({ page, activeTabState, withPageLifetime }) =>
					withPageLifetime(() =>
						clearInterceptRules({
							page,
							interceptState: activeTabState.interceptState,
						}),
					),
			}),
		},
	),
	cookies: commandGroup(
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
				args: z.object({ name: cookieName, value: cookieValue }),
				options: cookieOptions.extend({
					expires: z
						.number()
						.int()
						.refine(
							(value) => value > Date.now() / 1000,
							"--expires must be a future Unix time in seconds.",
						)
						.optional(),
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
				options: cookieOptions.extend({ name: cookieName.optional() }),
				keepsSnapshot: true,
				run: ({ withPage, sessionContext, input, request }) =>
					withPage(({ page }) =>
						clearCookies(sessionContext, page, input.options, request.json),
					),
			}),
		},
	),
	storage: commandGroup(
		{
			description: "Inspect and manage Web Storage",
			usage: "boathook --session NAME storage <local|session> <get|set|clear>",
		},
		{ local: storageCommands("local"), session: storageCommands("session") },
	),
	throttle: parsedPageCommand({
		behavior: readPage,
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
		plan: ({ args, options }) => {
			const mode = resolveThrottle(args.preset, options);
			return {
				inspection: mode === "status",
				run: ({ environment, request }) =>
					handleThrottle(environment, mode, request.json),
			};
		},
	}),
	offline: commandGroup(
		{
			description: "Set offline mode for the session",
			usage: `boathook --session NAME offline <on|off>

Applies to open pages and new tabs until disabled or the session stops.
Restoring connectivity preserves each tab’s throttle. Cached content may still load.

Examples:
  boathook --session NAME offline on     Enable offline mode
  boathook --session NAME offline off    Disable offline mode`,
		},
		{ on: offlineMode(true), off: offlineMode(false) },
	),
	status: parsedQueryCommand({
		entry: "step",
		description: "Inspect a running session",
		usage: "boathook session status NAME",
		run: async ({ readStatus }) =>
			readStatus
				? readStatus()
				: { ok: false as const, error: "Session status is unavailable." },
	}),
};
