import { z } from "incur";
import type { BrowserContext, BrowserContextOptions, Page } from "playwright";
import type { StealthOpts } from "../../browser/stealth.ts";
import type { ManagedTabs, TabRegistry, TabState } from "../../browser/tabs.ts";
import type { CommandConfig } from "../../config/schema.ts";
import { checkUnknownFlags, unknownFlagsError } from "../../flags.ts";
import type { CustomReporterRegistry } from "../../flows/custom-reporter.ts";
import type { FlowSource } from "../../flows/loader.ts";
import type { Request } from "../../ipc/protocol.ts";
import type { Response } from "../../ipc/result.ts";
import type { createDialogState } from "../dialog.ts";
import type { createInterceptState } from "../intercept.ts";
import type { createTraceState } from "../trace.ts";
import type { createVideoState } from "../video.ts";

export type SessionCommandServices = {
	sessionContext: BrowserContext;
	config: CommandConfig | null;
	stealthOpts?: StealthOpts;
	proxyConfig?: BrowserContextOptions["proxy"];
	flowSources?: Map<string, FlowSource>;
	flowLoadErrors?: string[];
	reloadFlows?: () => void;
	readStatus?: () => Promise<Response>;
	tabs: TabRegistry;
	managedTabs: ManagedTabs;
	customReporters: CustomReporterRegistry;
	dialogState: ReturnType<typeof createDialogState>;
	interceptState: ReturnType<typeof createInterceptState>;
	videoState: ReturnType<typeof createVideoState>;
	getTraceState: (
		context: BrowserContext,
	) => ReturnType<typeof createTraceState>;
	getScratchPage: (context: BrowserContext) => Promise<Page>;
	attachPageListeners: (page: Page, tab: TabState) => void;
	runTabCommand: (request: Request) => Promise<Response>;
	wipeSession: () => Promise<Response>;
};
export type SessionInvocation = SessionCommandServices & { request: Request };
type PageInvocation = SessionInvocation & {
	page: Page;
	activeTabState: TabState;
	identity: TabState["identity"];
};
type CommandMetadata = {
	description: string;
	usage: string;
	args?: z.ZodObject;
	options?: z.ZodObject;
	subcommands?: readonly string[];
	timeoutExempt?: boolean;
	keepsSnapshot?: boolean;
	freeform?: boolean;
	noPositionals?: boolean;
};
type PageCommand = CommandMetadata & {
	scope: "page";
	run: (context: PageInvocation) => Response | Promise<Response>;
	withoutPage?: (context: SessionInvocation) => Promise<Response> | undefined;
	waitForPage?: boolean;
};
type SessionCommand = CommandMetadata & {
	scope: "session";
	run: (context: SessionInvocation) => Promise<Response>;
};
export type BuiltinCommand = PageCommand | SessionCommand;

export function pageCommand(
	definition: Omit<PageCommand, "scope">,
): PageCommand {
	return { ...definition, scope: "page" };
}

export function positionals(...fields: string[]) {
	return z.object(
		Object.fromEntries(
			fields.map((field) => {
				const name = field.replace(/[?+*]$/, "");
				if (field.endsWith("+")) return [name, z.array(z.string()).min(1)];
				if (field.endsWith("*")) return [name, z.array(z.string()).optional()];
				return [name, field.endsWith("?") ? z.string().optional() : z.string()];
			}),
		),
	);
}

export function sessionCommand(
	definition: Omit<SessionCommand, "scope">,
): SessionCommand {
	return { ...definition, scope: "session" };
}
export function validateBuiltinInput(
	name: string,
	command: BuiltinCommand,
	args: string[],
): Response | undefined {
	const flags = Object.keys(command.options?.shape ?? {});
	const unknown = command.freeform ? [] : checkUnknownFlags(args, flags);
	if (unknown.length)
		return {
			ok: false,
			code: "INVALID_ARGUMENTS",
			exitCode: 2,
			error: unknownFlagsError(name, unknown),
		};
	if (command.noPositionals && args.some((arg) => !flags.includes(arg)))
		return {
			ok: false,
			code: "INVALID_ARGUMENTS",
			exitCode: 2,
			error: command.usage,
		};
	return undefined;
}
