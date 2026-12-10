import { Errors, Parser, z } from "incur";
import type { BrowserContext, BrowserContextOptions, Page } from "playwright";
import type { StealthOpts } from "../../browser/stealth.ts";
import type { ManagedTabs, TabRegistry, TabState } from "../../browser/tabs.ts";
import type { CommandConfig } from "../../config/schema.ts";
import type { CustomReporterRegistry } from "../../flows/custom-reporter.ts";
import type { FlowSource } from "../../flows/loader.ts";
import type { CommandFailure, Request } from "../../ipc/protocol.ts";
import type { Response } from "../../ipc/result.ts";
import type { createDialogState } from "../dialog.ts";
import { checkUnknownFlags, unknownFlagsError } from "../flags.ts";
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
	tabsChanged: () => void;
	wipeSession: () => Promise<Response>;
};
export type SessionInvocation = SessionCommandServices & {
	request: Request;
	executionDeadline?: number;
	signal?: AbortSignal;
};
type PageInvocation = SessionInvocation & {
	page: Page;
	activeTabState: TabState;
	identity: TabState["identity"];
};
type CommandMetadata = {
	description: string;
	usage?: string;
	details?: string;
	args?: z.ZodObject;
	options?: z.ZodObject;
	subcommands?: readonly string[];
	timeoutExempt?: boolean;
	keepsSnapshot?: boolean;
};

type Run<Context> = (context: Context) => Response | Promise<Response>;
type Prepared<Context> = { ok: true; run: Run<Context> } | CommandFailure;
type Command<Context> = CommandMetadata & {
	prepare: (name: string, argv: string[]) => Prepared<Context>;
};
type PageCommand = Command<PageInvocation> & {
	scope: "page";
	withoutPage?: (context: SessionInvocation) => Promise<Response> | undefined;
};
type SessionCommand = Command<SessionInvocation> & {
	scope: "session";
};
export type BuiltinCommand = PageCommand | SessionCommand;

type ArgvCommand<Context> = CommandMetadata & {
	run: Run<Context>;
	freeform?: boolean;
};

function invalidArguments(error: string): CommandFailure {
	return { ok: false, code: "INVALID_ARGUMENTS", exitCode: 2, error };
}

function argvCommand<Context>({
	run,
	freeform,
	...metadata
}: ArgvCommand<Context>): Command<Context> {
	return {
		...metadata,
		prepare(name, argv) {
			const unknown = freeform
				? []
				: checkUnknownFlags(argv, Object.keys(metadata.options?.shape ?? {}));
			return unknown.length
				? invalidArguments(unknownFlagsError(name, unknown))
				: { ok: true, run };
		},
	};
}

export function argvPageCommand({
	withoutPage,
	...definition
}: ArgvCommand<PageInvocation> &
	Pick<PageCommand, "withoutPage">): PageCommand {
	return { ...argvCommand(definition), scope: "page", withoutPage };
}

export function argvSessionCommand(
	definition: ArgvCommand<SessionInvocation>,
): SessionCommand {
	return { ...argvCommand(definition), scope: "session" };
}

type Schema = z.ZodObject | undefined;
type ParsedCommand<Context, Args extends Schema, Options extends Schema> = Pick<
	CommandMetadata,
	"description" | "usage" | "details" | "timeoutExempt" | "keepsSnapshot"
> & {
	args?: Args;
	options?: Options;
	alias?: Record<string, string>;
	negated?: readonly string[];
	run: Run<Context & { input: Parser.parse.ReturnType<Args, Options> }>;
};

function flagName(key: string, alias?: string, negated = false) {
	return alias
		? `-${alias}`
		: `--${negated ? "no-" : ""}${key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`;
}

export function optionFlags(
	options?: z.ZodObject,
	alias?: Record<string, string>,
	negated?: readonly string[],
) {
	return z.object(
		Object.fromEntries(
			Object.entries(options?.shape ?? {}).map(([key, schema]) => [
				flagName(key, alias?.[key], negated?.includes(key)),
				schema,
			]),
		),
	);
}

function isVariadic(field: unknown): boolean {
	while (field instanceof z.ZodType && "innerType" in field.def)
		field = field.def.innerType;
	return field instanceof z.ZodArray;
}

function parsedCommand<Context, Args extends Schema, Options extends Schema>({
	args,
	options,
	alias,
	negated,
	run,
	...metadata
}: ParsedCommand<Context, Args, Options>): Command<Context> {
	// Incur discards excess fixed positionals unless the schema captures them.
	const operands = args ?? z.object({});
	const strictArgs = isVariadic(Object.values(operands.shape).at(-1))
		? operands
		: operands.safeExtend({
				extraPositionals: z
					.array(z.never({ error: "Unexpected positional arguments." }))
					.optional(),
			});
	const flags = optionFlags(options, alias, negated);
	return {
		...metadata,
		args,
		options: flags,
		prepare(name, argv) {
			try {
				const unknown = checkUnknownFlags(argv, Object.keys(flags.shape));
				if (unknown.length)
					return invalidArguments(unknownFlagsError(name, unknown));
				const parsed = Parser.parse(argv, {
					args: strictArgs,
					options,
					alias,
				});
				const input: Parser.parse.ReturnType<Args, Options> = {
					args: parsed.args as Parser.parse.ReturnType<Args, Options>["args"],
					options: parsed.options,
				};
				return { ok: true, run: (context) => run({ ...context, input }) };
			} catch (error) {
				const message =
					error instanceof Errors.BaseError
						? error.shortMessage
						: error instanceof Error
							? error.message
							: String(error);
				return invalidArguments(
					`${message} Run 'boathook help ${name}' for usage.`,
				);
			}
		},
	};
}

export function parsedPageCommand<
	Args extends Schema = undefined,
	Options extends Schema = undefined,
>(definition: ParsedCommand<PageInvocation, Args, Options>): PageCommand {
	return { ...parsedCommand(definition), scope: "page" };
}

export function parsedSessionCommand<
	Args extends Schema = undefined,
	Options extends Schema = undefined,
>(definition: ParsedCommand<SessionInvocation, Args, Options>): SessionCommand {
	return { ...parsedCommand(definition), scope: "session" };
}

export function commandUsage(name: string, command: BuiltinCommand): string {
	if (command.usage) return command.usage;
	const argumentsHelp = Object.entries(command.args?.shape ?? {}).map(
		([key, schema]) => (schema.isOptional() ? `[${key}]` : `<${key}>`),
	);
	const flagsHelp = Object.entries(command.options?.shape ?? {}).map(
		([flag, schema]) => {
			const inner = schema instanceof z.ZodOptional ? schema.unwrap() : schema;
			const token =
				inner instanceof z.ZodBoolean
					? flag
					: `${flag} <${flag.replace(/^-+/, "")}>`;
			return schema.isOptional() ? `[${token}]` : token;
		},
	);
	const invocation = [
		"boathook [--json] --session NAME",
		name,
		...argumentsHelp,
		...flagsHelp,
	].join(" ");
	return command.details ? `${invocation}\n\n${command.details}` : invocation;
}

export { callerPath } from "@boathook/plugin-sdk";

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
