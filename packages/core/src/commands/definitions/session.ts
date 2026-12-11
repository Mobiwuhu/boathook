import { z } from "incur";
import {
	parseProfileName,
	profileNameSchema,
	requireWholeSession,
} from "../../session/name.ts";
import { handleAuthState } from "../auth-state.ts";
import { handleCookies } from "../cookies.ts";
import { handleDialog } from "../dialog.ts";
import { handleFrame } from "../frame.ts";
import { handleIntercept } from "../intercept.ts";
import { handleLogin } from "../login.ts";
import { handleOffline } from "../offline.ts";
import { handleSpace, spaceSubcommands, spaceUsage } from "../space.ts";
import { handleStorage } from "../storage.ts";
import {
	handleTab,
	selectTabTarget,
	tabSchedule,
	tabSubcommands,
	tabUsage,
} from "../tab.ts";
import { handleThrottle } from "../throttle.ts";
import { handleWipe } from "../wipe.ts";
import {
	argvPageCommand,
	argvSessionCommand,
	argvSessionPageCommand,
	callerPath,
	parsedSessionCommand,
	positionals,
} from "./definition.ts";

export const sessionCommands = {
	"auth-state": argvSessionPageCommand({
		description: "Save or load auth state",
		usage: `boathook --session NAME auth-state save <path>   Save cookies and localStorage to file
boathook --session NAME auth-state load <path>   Load cookies and localStorage from file`,
		args: z.object({ action: z.string(), path: callerPath() }),

		subcommands: ["save", "load"],
		run: ({ page, request, sessionContext }) =>
			handleAuthState(sessionContext, page, request.args),
	}),
	login: argvPageCommand({
		description: "Log in using configured environment",
		usage: `boathook --session NAME login --env <environment>

Flags:
  --env <environment>   Required. Environment name from the session configuration

Set the credential variables and BOATHOOK_TRUST_PROJECT_CONFIG=1 when starting the session.`,
		options: z.object({ "--env": z.string().optional() }),

		run: ({ page, request, config }) => handleLogin(config, page, request.args),
	}),
	tab: argvSessionCommand({
		description: "Manage browser tabs",
		usage: tabUsage,
		args: z.object({
			action: z.enum(tabSubcommands),
			target: z.string().optional(),
		}),
		subcommands: tabSubcommands,
		schedule: tabSchedule,
		selectTarget: selectTabTarget,
		run: ({ request, managedTabs, space, targetTab }) =>
			handleTab(managedTabs, request, { space, tab: targetTab }),
	}),
	space: parsedSessionCommand({
		description: "Manage named groups of tabs",
		usage: spaceUsage,
		args: z.object({
			action: z.enum(spaceSubcommands),
			name: profileNameSchema.optional(),
		}),
		subcommands: spaceSubcommands,
		schedule: ({ args: [action] }) =>
			action === "list" ? "control" : undefined,
		selectTarget(tabs, { args: [action, name] }, space) {
			requireWholeSession(space);
			return {
				space: tabs.selectSpace(
					(action === "close" || action === "switch") && name !== undefined
						? parseProfileName(name)
						: undefined,
				),
			};
		},
		run: ({ request, managedTabs, input, sessionName, space }) =>
			handleSpace(managedTabs, input.args, {
				sessionName,
				space,
				json: request.json ?? false,
			}),
	}),
	wipe: argvSessionCommand({
		description: "Clear all session data",
		usage:
			"boathook --session NAME wipe\n\nClears cookies, localStorage, sessionStorage, extra Spaces and tabs, and buffers without stopping the daemon.",
		run: ({ sessionContext, managedTabs }) =>
			handleWipe(sessionContext, managedTabs),
	}),
	dialog: argvPageCommand({
		schedule: "control",
		keepsSnapshot: true,
		description: "Handle browser dialogs (alert, confirm, prompt)",
		usage: `boathook --session NAME dialog accept [text]      Accept pending dialog (optional input text)
boathook --session NAME dialog dismiss            Dismiss pending dialog
boathook --session NAME dialog status             Show pending dialog info and auto-mode
boathook --session NAME dialog auto-accept        Automatically accept all future dialogs
boathook --session NAME dialog auto-dismiss       Automatically dismiss all future dialogs
boathook --session NAME dialog auto-off           Disable auto-mode (queue dialogs)`,
		args: positionals("action", "text?"),

		subcommands: [
			"accept",
			"dismiss",
			"status",
			"auto-accept",
			"auto-dismiss",
			"auto-off",
		],
		run: ({ request, activeTabState }) =>
			handleDialog(activeTabState.dialogState, request.args),
	}),
	frame: argvPageCommand({
		description: "Navigate and inspect iframes",
		usage: `boathook --session NAME frame list                 List all frames
boathook --session NAME frame switch <target>     Switch to frame by index, name, or URL substring
boathook --session NAME frame main                Show main frame info`,
		args: positionals("action", "target?"),

		subcommands: ["list", "switch", "main"],
		run: ({ page, request, activeTabState }) =>
			handleFrame(page, request.args, activeTabState),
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
		args: positionals("action", "pattern?"),
		options: z.object({
			"--status": z.string().optional(),
			"--body": z.string().optional(),
			"--content-type": z.string().optional(),
		}),

		subcommands: ["add", "remove", "list", "clear"],
		run: ({ request, activeTabState }) =>
			handleIntercept(activeTabState, request.args),
	}),
	cookies: argvSessionCommand({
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
		args: positionals("kind?"),

		subcommands: ["local", "session"],
		keepsSnapshot: true,
		run: ({ page, request }) =>
			handleStorage(page, request.args, {
				json: request.json,
			}),
	}),
	throttle: argvPageCommand({
		description: "Simulate network throttling via CDP",
		usage: `boathook --session NAME throttle <preset|off|status> [--download KB/s] [--upload KB/s] [--latency ms]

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
		args: positionals("preset?"),
		options: z.object({
			"--download": z.string().optional(),
			"--upload": z.string().optional(),
			"--latency": z.string().optional(),
		}),

		run: ({ page, request }) => handleThrottle(page, request.args),
	}),
	offline: argvPageCommand({
		description: "Simulate offline network conditions via CDP",
		usage: `boathook --session NAME offline <on|off>

Enables or disables offline mode using Chrome DevTools Protocol.
When enabled, all network requests will fail as if the device has no connection.

Examples:
  boathook --session NAME offline on     Enable offline mode
  boathook --session NAME offline off    Disable offline mode`,
		args: positionals("state"),

		subcommands: ["on", "off"],
		run: ({ page, request }) => handleOffline(page, request.args),
	}),
	status: parsedSessionCommand({
		schedule: "control",
		description: "Inspect a running session",
		usage: "boathook status NAME",
		timeoutExempt: true,
		run: async ({ readStatus }) =>
			readStatus
				? readStatus()
				: { ok: false as const, error: "Session status is unavailable." },
	}),
};
