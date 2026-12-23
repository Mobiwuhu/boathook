import { t } from "@boathook/i18n";
import { type Parser, z } from "incur";
import type { BrowserContext, Page } from "playwright";
import type { PageEnvironment } from "../../browser/environment.ts";
import type {
	InputUse,
	ModifiedPointer,
	PageInputHolds,
} from "../../browser/input-holds.ts";
import type { DocumentRoot, TabState } from "../../browser/tabs.ts";
import type { CommandConfig } from "../../config/schema.ts";
import type { CustomReporterRegistry } from "../../flows/custom-reporter.ts";
import type { FlowRuntime } from "../../flows/runner.ts";
import type {
	CommandFailure,
	CommandFields,
	Request,
	WireRequest,
} from "../../ipc/protocol.ts";
import type { Response } from "../../ipc/result.ts";
import type { SessionClipboard } from "../clipboard.ts";
import type { DialogInput } from "../dialog.ts";
import type { PublishedState } from "../queries.ts";
import type { createRecordHandler } from "../record/handler.ts";
import type { Script } from "../script.ts";
import type { TabRegistry } from "../tab.ts";
import type { createTraceRecorder } from "../trace.ts";
import type { createVideoState } from "../video.ts";

type SessionCommandServices = {
	clipboard: SessionClipboard;
	config: CommandConfig | null;
	customReporters?: CustomReporterRegistry;
	videoState: ReturnType<typeof createVideoState>;
	trace: ReturnType<typeof createTraceRecorder>;
	record: ReturnType<typeof createRecordHandler>;
};
export type SessionInvocation = SessionCommandServices & {
	request: Request;
	executionDeadline?: number;
	signal?: AbortSignal;
	withPage: UsePage;
	withContext: <T>(
		run: (context: BrowserInvocation) => T | Promise<T>,
	) => Promise<T>;
	flowRuntime: FlowRuntime;
	runRole: <T>(
		environment: string,
		run: (runtime: FlowRuntime) => Promise<T>,
	) => Promise<T>;
};
export type PageInvocation = Pick<
	SessionInvocation,
	"config" | "request" | "executionDeadline" | "signal"
> & {
	clipboard: SessionClipboard;
	page: Page;
	activeTabState: TabState;
	script: (script: Script) => Promise<Response>;
	inputHolds: PageInputHolds;
	environment: PageEnvironment;
	target: () => DocumentRoot;
	identity: TabState["identity"];
	withPageLifetime: <T>(run: () => T) => Promise<Awaited<T>>;
};
type UsePage = <T>(run: (page: PageInvocation) => T | Promise<T>) => Promise<T>;
type BrowserInvocation = {
	sessionContext: BrowserContext;
	setOffline: (offline: boolean) => Promise<void>;
	signal: AbortSignal;
	tabs: TabRegistry;
	tabPage: (tab: TabState) => Page;
	resumeTab: (tab: TabState) => Promise<void>;
	withPage: UsePage;
	withScratchPage: <T>(
		run: (page: Page) => Promise<T>,
		options?: { reuse?: boolean },
	) => Promise<T>;
};
type SessionServices = Omit<SessionInvocation, "withContext">;
export type ContextInvocation = SessionServices & BrowserInvocation;
type Inventory = {
	request: Readonly<Request>;
	config: CommandConfig | null;
	videoState: Pick<
		SessionCommandServices["videoState"],
		"status" | "directory"
	>;
};
export type RunInventory = Run<Inventory>;
export type OperandSyntax = "delimited";
export type ReadCliInput = (
	input: NonNullable<WireRequest["input"]>,
	stdin: Bun.BunFile,
) => Promise<void>;
type CommandMetadata = {
	// Unmarked commands can be called both directly and from a flow.
	entry?: "standalone" | "step";
	syntax?: OperandSyntax;
	readCliInput?: ReadCliInput;
	requiresTab?: boolean;

	description: string;
	usage?: string;
	details?: string;
	args?: z.ZodObject;
	options?: z.ZodObject;
	subcommands?: readonly string[];
	timeoutExempt?: boolean;
	keepsSnapshot?: boolean;
	behavior?: PageBehavior;
};

// One page action selects one complete policy. A reader cannot request input
// focus, and following a popup always requires pointer admission.
export type PageBehavior =
	| { effect: "read"; inputUse?: never; documentOnly?: boolean }
	| { effect: "activate"; inputUse: "pointer" | ModifiedPointer }
	| { effect: "change"; inputUse?: InputUse }
	| { effect: "invalidate"; inputUse?: "unheld"; documentOnly?: boolean };

export const readPage = { effect: "read" } as const;
// Document calls can abandon a late renderer reply. Other readers may own
// browser settings, output files or other resources that still need cleanup.
export const readDocument = { ...readPage, documentOnly: true } as const;
export const changePage = { effect: "change" } as const;
export const inputAction = (inputUse: InputUse): PageBehavior => ({
	effect: "change",
	inputUse,
});
export function observable(behavior?: PageBehavior) {
	return behavior?.effect === "activate" || behavior?.effect === "change";
}

type Run<Context> = (context: Context) => Response | Promise<Response>;
type Prepared<Context> =
	| (ExecutionPlan & {
			ok: true;
			run: Run<Context>;
	  })
	| CommandFailure;
type Command<Context> = CommandMetadata & {
	prepare: (
		name: string,
		fields: CommandFields,
		globals?: Pick<Request, "tab">,
	) => Prepared<Context>;
};
export type PageCommand = Omit<Command<PageInvocation>, "prepare"> & {
	scope: "page";
	prepare(
		...args: Parameters<Command<PageInvocation>["prepare"]>
	):
		| CommandFailure
		| (Prepared<PageInvocation> & { ok: true; behavior: PageBehavior });
};
type SessionCommand = Command<SessionInvocation> & {
	scope: "session";
};
type InspectionCommand = Command<Inventory> & { scope: "inspect" };
type QueryCommand = Command<PublishedState> & {
	scope: "query";
};
// Replies can release a pending native dialog without starting a second browser operation.
type DialogControl = CommandMetadata & {
	scope: "page";
	prepare: (
		name: string,
		fields: CommandFields,
	) => CommandFailure | { ok: true; dialog: DialogInput };
};
export type BuiltinCommand =
	| DialogControl
	| PageCommand
	| SessionCommand
	| QueryCommand
	| InspectionCommand;

type GroupMetadata = Pick<
	CommandMetadata,
	"description" | "usage" | "timeoutExempt" | "entry"
>;
export type CommandGroup = GroupMetadata &
	ReturnType<typeof groupSchema> & {
		actions: Record<string, BuiltinCommand | CommandGroup>;
	};

export function commandGroup(
	metadata: GroupMetadata,
	actions: CommandGroup["actions"],
): CommandGroup {
	return { ...metadata, actions, ...groupSchema(actions) };
}

function groupSchema(actions: Record<string, unknown>) {
	const subcommands = Object.keys(actions);
	return {
		subcommands,
		options: undefined,
		syntax: undefined,
		args: z.object({
			action: z.enum(subcommands),
			operands: z.array(z.string()).optional(),
		}),
	};
}

export function invalidArguments(error: string): CommandFailure {
	return { ok: false, code: "INVALID_ARGUMENTS", exitCode: 2, error };
}

type Schema = z.ZodObject | undefined;
export type ExecutionPlan = {
	exclusive?: boolean;
	inspection?: boolean;
	// Session-wide work requires idle input unless it is safe to run during a hold.
	allowHeldInput?: true;
	behavior?: PageBehavior;
};
type ParsedCommand<Context, Args extends Schema, Options extends Schema> = Pick<
	CommandMetadata,
	| "description"
	| "usage"
	| "entry"
	| "details"
	| "timeoutExempt"
	| "keepsSnapshot"
	| "behavior"
	| "subcommands"
	| "syntax"
	| "requiresTab"
	| "readCliInput"
> & {
	args?: Args;
	options?: Options;
	alias?: Record<string, string>;
	plan?: (input: Parser.parse.ReturnType<Args, Options>) => ExecutionPlan;
	run: Run<Context & { input: Parser.parse.ReturnType<Args, Options> }>;
};

// A plan can close over validated inputs when execution needs a resolved value.
// Both forms produce the same prepared call before scheduler admission.
type PreparedDefinition<C, A extends Schema, O extends Schema> =
	| ParsedCommand<C, A, O>
	| (Omit<ParsedCommand<C, A, O>, "run" | "plan"> & {
			run?: never;
			plan(
				input: Parser.parse.ReturnType<A, O>,
			): ExecutionPlan & { run: Run<C> };
	  });

function flagName(key: string, alias?: string) {
	return alias
		? `-${alias}`
		: `--${key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`;
}

function optionFlags(options?: z.ZodObject, alias?: Record<string, string>) {
	return z.object(
		Object.fromEntries(
			Object.entries(options?.shape ?? {}).flatMap(([key, schema]) => {
				const short = alias?.[key];
				const entries = [
					[
						flagName(key, short),
						short ? schema.meta({ ...schema.meta(), inputName: key }) : schema,
					] as const,
				];
				if (short) entries.push([flagName(key), schema]);
				return entries;
			}),
		),
	);
}

function optionType(field: unknown): unknown {
	while (field instanceof z.ZodType && "innerType" in field.def)
		field = field.def.innerType;
	return field;
}

function withParsedInput<A extends Schema, O extends Schema, Result>(
	{
		args,
		options,
		alias,
		...metadata
	}: Omit<ParsedCommand<never, A, O>, "plan" | "run">,
	bind: (input: Parser.parse.ReturnType<A, O>) => Result,
) {
	const flags = optionFlags(options, alias);
	const validation = {
		error: (issue: z.core.$ZodRawIssue) =>
			issue.input === undefined
				? t("help.definition.missingRequiredValue")
				: undefined,
	};
	return {
		...metadata,
		args,
		options: flags,
		prepare(
			name: string,
			fields: CommandFields,
			globals?: Pick<Request, "tab">,
		) {
			if (metadata.requiresTab && !globals?.tab)
				return invalidArguments(
					t("help.definition.requiresTabNameOrTabId", { name }),
				);
			try {
				return bind({
					args: args?.parse(fields.args, validation) ?? {},
					options: options?.parse(fields.options, validation) ?? {},
				} as Parser.parse.ReturnType<A, O>);
			} catch (error) {
				const message =
					error instanceof z.ZodError
						? error.issues
								.map((issue) => {
									const field = issue.path.join(".");
									return field ? `${field}: ${issue.message}` : issue.message;
								})
								.join(" ")
						: error instanceof Error
							? error.message
							: String(error);
				return invalidArguments(
					t("help.definition.runHelpUsage", { message, name }),
				);
			}
		},
	};
}

function parsedCommand<Context, A extends Schema, O extends Schema>({
	plan,
	run,
	...metadata
}: PreparedDefinition<Context, A, O>): Command<Context> {
	return withParsedInput<A, O, Prepared<Context>>(metadata, (input) => {
		if (!run) return { ok: true, ...plan(input) };
		return {
			ok: true,
			...plan?.(input),
			run: (context) => run({ ...context, input }),
		};
	});
}
export function dialogControl<
	A extends Schema = undefined,
	O extends Schema = undefined,
>({
	reply,
	...metadata
}: Omit<ParsedCommand<never, A, O>, "run" | "plan"> & {
	reply: (input: Parser.parse.ReturnType<A, O>) => DialogInput;
}): DialogControl {
	return {
		scope: "page",
		...withParsedInput<A, O, { ok: true; dialog: DialogInput }>(
			metadata,
			(input) => ({ ok: true, dialog: reply(input) }),
		),
	};
}
export function parsedPageCommand<
	Args extends Schema = undefined,
	Options extends Schema = undefined,
>(
	definition: PreparedDefinition<PageInvocation, Args, Options> & {
		behavior: PageBehavior;
		keepsSnapshot?: never;
	},
): PageCommand {
	const { prepare, ...metadata } = parsedCommand(definition);
	return {
		...metadata,
		scope: "page",
		prepare(...args) {
			const prepared = prepare(...args);
			if (!prepared.ok) return prepared;
			return {
				...prepared,
				behavior: prepared.behavior ?? definition.behavior,
			};
		},
	};
}

export function parsedSessionCommand<
	Args extends Schema = undefined,
	Options extends Schema = undefined,
>(
	definition: PreparedDefinition<SessionServices, Args, Options>,
): SessionCommand {
	return { ...parsedCommand(definition), scope: "session" };
}

// Attach the browser operation once, including its cancellation signal. A planned
// command and a direct handler receive exactly the same operation-scoped services.
export function parsedContextCommand<
	Args extends Schema = undefined,
	Options extends Schema = undefined,
>(
	definition: PreparedDefinition<ContextInvocation, Args, Options>,
): SessionCommand {
	const { prepare, ...metadata } = parsedCommand(definition);
	return {
		...metadata,
		scope: "session",
		prepare(name, fields, globals) {
			const prepared = prepare(name, fields, globals);
			if (!prepared.ok) return prepared;
			return {
				...prepared,
				run: ({ withContext, ...session }) =>
					withContext((context) => prepared.run({ ...session, ...context })),
			};
		},
	};
}

export function inspectCommand<
	Args extends Schema = undefined,
	Options extends Schema = undefined,
>(definition: ParsedCommand<Inventory, Args, Options>): InspectionCommand {
	return { ...parsedCommand(definition), scope: "inspect" };
}
export function parsedQueryCommand(
	definition: ParsedCommand<PublishedState, undefined, undefined>,
): QueryCommand {
	return { ...parsedCommand(definition), scope: "query" };
}

export function commandUsage(name: string, command: CommandMetadata): string {
	const prefix = observable(command.behavior)
		? "boathook [--observe]"
		: "boathook";
	if (command.usage) return command.usage.replace(/^boathook\b/, prefix);
	const argumentsHelp = Object.entries(command.args?.shape ?? {}).map(
		([key, schema]) => (schema.isOptional() ? `[${key}]` : `<${key}>`),
	);
	const flagsHelp = Object.entries(command.options?.shape ?? {}).map(
		([flag, schema]) => {
			const inner = optionType(schema);
			const token =
				inner instanceof z.ZodBoolean
					? flag
					: `${flag} <${flag.replace(/^-+/, "")}>`;
			return schema.isOptional() ? `[${token}]` : token;
		},
	);
	const invocation = [
		t("help.definition.jsonSessionName", {
			prefix,
			suffix: command.requiresTab ? t("help.definition.tabTab") : "",
		}),
		name,
		...argumentsHelp,
		...flagsHelp,
	].join(" ");
	return command.details ? `${invocation}\n\n${command.details}` : invocation;
}

export { callerPath } from "@boathook/plugin-sdk";
