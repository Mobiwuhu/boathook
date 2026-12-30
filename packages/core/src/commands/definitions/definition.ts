import { t } from "@boathook/i18n";
import type { ParsedInput } from "@boathook/plugin-sdk";
import type { BrowserContext, Page } from "playwright";
import { z } from "zod";
import type { PageEnvironment } from "../../browser/environment.ts";
import type {
	InputUse,
	ModifiedPointer,
	PageInputHolds,
} from "../../browser/input-holds.ts";
import type { DocumentRoot, TabState } from "../../browser/tabs.ts";
import type { CommandConfig } from "../../config/schema.ts";
import type {
	CommandFailure,
	CommandFields,
	Request,
	WireRequest,
} from "../../ipc/protocol.ts";
import type { Response } from "../../ipc/result.ts";
import type { ExecutionScope } from "../../runtime/timeout.ts";
import type { SessionClipboard } from "../clipboard.ts";
import type { DialogInput } from "../dialog.ts";
import { longFlag } from "../prepare.ts";
import type { PublishedState } from "../queries.ts";
import type { Script } from "../script.ts";
import type { TabRegistry } from "../tab.ts";
import { enabled, type Target, type TargetRule, targetFor } from "../target.ts";
import type { createTraceRecorder } from "../trace.ts";
import type { createVideoState } from "../video.ts";

type CommandRequest = Readonly<Pick<Request, "json" | "cwd" | "timeout">>;
type SessionCommandServices = {
	clipboard: SessionClipboard;
	config: Omit<CommandConfig, "timeout"> | null;
	videoState: ReturnType<typeof createVideoState>;
	trace: ReturnType<typeof createTraceRecorder>;
};
export type SessionInvocation = SessionCommandServices &
	ExecutionScope & {
		request: CommandRequest & Readonly<Pick<Request, "tab" | "snapshotId">>;
		withPage: UsePage;
		withContext: <T>(
			run: (context: BrowserInvocation) => T | Promise<T>,
		) => Promise<T>;
	};
export type PageInvocation = Pick<SessionInvocation, "config"> &
	ExecutionScope & {
		request: CommandRequest;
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
	request: Pick<CommandRequest, "json">;
	videoState: Pick<SessionCommandServices["videoState"], "directory">;
};

export type OperandSyntax = "delimited";
export type ReadCliInput = (
	input: NonNullable<WireRequest["input"]>,
	stdin: Bun.BunFile,
) => Promise<void>;
// Exclusive page operations serialize shared state. Only context access grants
// the script a browser-wide channel. Either requires the same scheduling slot.
export type PageAccess = "exclusive" | "context";
type CommandMetadata = {
	syntax?: OperandSyntax;
	readCliInput?: { field: string; value: true | "-"; read: ReadCliInput };
	target?: TargetRule;
	access?: PageAccess | { field: string; present: PageAccess };
	annotate?: true;

	description: string;
	usage?: string;
	details?: string;
	args?: z.ZodObject;
	options?: z.ZodObject;
	subcommands?: readonly string[];
	defaultTimeoutMs?: number;
	keepsSnapshot?: boolean;
	behavior?: PageBehavior;
};

// One page action selects one complete policy. A reader cannot request input
// focus, and following a popup always requires pointer admission.
export type PageBehavior =
	| { effect: "read" | "wait"; inputUse?: never }
	| { effect: "evaluate"; access?: never; inputUse?: never }
	| { effect: "activate"; inputUse: "pointer" | ModifiedPointer }
	| { effect: "change"; inputUse?: InputUse }
	| { effect: "invalidate"; inputUse?: "unheld" };

// Only used to bind an action. A page handle and step label never enter the shared event.
export type ActionContext = Readonly<{
	target: Page | "session";
	effect?: PageBehavior["effect"];
	step?: string;
}>;

export const readPage = { effect: "read" } as const;
export const changePage = { effect: "change" } as const;
export const inputAction = (inputUse: InputUse): PageBehavior => ({
	effect: "change",
	inputUse,
});
export function observable(behavior?: PageBehavior) {
	return (
		behavior?.effect === "wait" ||
		behavior?.effect === "evaluate" ||
		behavior?.effect === "activate" ||
		behavior?.effect === "change"
	);
}

type Run<Context> = (context: Context) => Response | Promise<Response>;
type Prepared<Context> =
	| (ExecutionPlan & {
			ok: true;
			target?: Target;
			access?: PageAccess;
			run: Run<Context>;
	  })
	| CommandFailure;
type Command<Context> = CommandMetadata & {
	prepare: (name: string, fields: CommandFields) => Prepared<Context>;
};
export type PageCommand = Omit<Command<PageInvocation>, "prepare"> & {
	scope: "page";
	prepare(...args: Parameters<Command<PageInvocation>["prepare"]>):
		| CommandFailure
		| (Prepared<PageInvocation> & {
				ok: true;
				behavior: PageBehavior;
		  });
};
type SessionCommand = Omit<Command<SessionInvocation>, "prepare"> & {
	scope: "session";
	prepare(
		...args: Parameters<Command<SessionInvocation>["prepare"]>
	):
		| Prepared<SessionInvocation>
		| { ok: true; target: "page"; read: Run<PageInvocation> };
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

type GroupMetadata = Pick<CommandMetadata, "description" | "usage">;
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
	annotate?: boolean;
	inspection?: boolean;
	// Session-wide work requires idle input unless it is safe to run during a hold.
	allowHeldInput?: true;
	behavior?: PageBehavior;
};
type ParsedCommand<Context, Args extends Schema, Options extends Schema> = Pick<
	CommandMetadata,
	| "description"
	| "usage"
	| "details"
	| "defaultTimeoutMs"
	| "keepsSnapshot"
	| "behavior"
	| "subcommands"
	| "syntax"
	| "target"
	| "access"
	| "annotate"
	| "readCliInput"
> & {
	args?: Args;
	options?: Options;
	alias?: Record<string, string>;
	plan?: (input: ParsedInput<Args, Options>) => ExecutionPlan;
	run: Run<Context & { input: ParsedInput<Args, Options> }>;
};

// A plan can close over validated inputs when execution needs a resolved value.
// Both forms produce the same prepared call before scheduler admission.
type PreparedDefinition<C, A extends Schema, O extends Schema> =
	| ParsedCommand<C, A, O>
	| (Omit<ParsedCommand<C, A, O>, "run" | "plan"> & {
			run?: never;
			plan(input: ParsedInput<A, O>): ExecutionPlan & { run: Run<C> };
	  });

function optionFlags(options?: z.ZodObject, alias?: Record<string, string>) {
	return z.object(
		Object.fromEntries(
			Object.entries(options?.shape ?? {}).flatMap(([key, schema]) => {
				const short = alias?.[key];
				const entries = [
					[
						short ? `-${short}` : longFlag(key),
						short ? schema.meta({ ...schema.meta(), inputName: key }) : schema,
					] as const,
				];
				if (short) entries.push([longFlag(key), schema]);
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
	bind: (input: ParsedInput<A, O>) => Result,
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
		prepare(name: string, fields: CommandFields) {
			try {
				return bind({
					args: args?.parse(fields.args, validation) ?? {},
					options: options?.parse(fields.options, validation) ?? {},
				} as ParsedInput<A, O>);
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
		// Resolve the policy after defaults and transforms, from the handler's input.
		const fields: Record<string, unknown> = { ...input.args, ...input.options };
		const target = metadata.target && targetFor(metadata.target, fields);
		const rule = metadata.access;
		const access =
			typeof rule === "object"
				? enabled(fields[rule.field])
					? rule.present
					: undefined
				: rule;
		const prepared = run
			? {
					...plan?.(input),
					run: (context: Context) => run({ ...context, input }),
				}
			: plan(input);
		return { ok: true, ...prepared, target, access };
	});
}
export function dialogControl<
	A extends Schema = undefined,
	O extends Schema = undefined,
>({
	reply,
	...metadata
}: Omit<ParsedCommand<never, A, O>, "run" | "plan"> & {
	reply: (input: ParsedInput<A, O>) => DialogInput;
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
		prepare(name, fields) {
			const prepared = prepare(name, fields);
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
		prepare(name, fields) {
			const prepared = prepare(name, fields);
			if (!prepared.ok) return prepared;
			return {
				...prepared,
				run: ({ withContext, ...session }) =>
					withContext((context) => prepared.run({ ...session, ...context })),
			};
		},
	};
}

// A URL requires a managed scratch page. A current-page report only owns its tab.
export function pageReport<A extends Schema, O extends Schema>({
	plan,
	source,
	...metadata
}: Omit<ParsedCommand<never, A, O>, "plan" | "run"> & {
	source: string;
	plan(
		input: ParsedInput<A, O>,
	): { read: Run<PageInvocation> } | { scratch: Run<ContextInvocation> };
}): SessionCommand {
	return {
		scope: "session",
		target: { field: source, present: "session", absent: "page" },
		access: { field: source, present: "context" },
		...withParsedInput<A, O, ReturnType<SessionCommand["prepare"]>>(
			metadata,
			(input) => {
				const report = plan(input);
				if ("read" in report)
					return { ok: true, target: "page", read: report.read };
				return {
					ok: true,
					run: ({ withContext, ...session }) =>
						withContext((context) =>
							report.scratch({ ...session, ...context }),
						),
				};
			},
		),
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
	if (command.usage) {
		if (command.behavior?.effect !== "evaluate")
			return command.usage.replace(/^boathook\b/, prefix);
		const [synopsis, ...details] = command.usage.split("\n\n");
		return [synopsis?.replace(/^boathook\b/gm, prefix), ...details].join(
			"\n\n",
		);
	}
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
		t("help.definition.sessionName", {
			prefix,
			suffix: command.target === "required" ? t("help.definition.tabTab") : "",
		}),
		name,
		...argumentsHelp,
		...flagsHelp,
	].join(" ");
	return command.details ? `${invocation}\n\n${command.details}` : invocation;
}

export { callerPath } from "@boathook/plugin-sdk";
