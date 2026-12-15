import { parseCommandInput } from "@boathook/plugin-sdk";
import { Errors, type Parser, z } from "incur";
import type { BrowserContext, Page } from "playwright";
import { type PageContent, runWithPageSource } from "../../browser/content.ts";
import type { PageEnvironment } from "../../browser/environment.ts";
import type { InputUse, PageInputHolds } from "../../browser/input-holds.ts";
import type { DocumentRoot, TabState } from "../../browser/tabs.ts";
import type { CommandConfig, FlowCommand } from "../../config/schema.ts";
import type { CustomReporterRegistry } from "../../flows/custom-reporter.ts";
import type { FlowRuntime } from "../../flows/runner.ts";
import type { CommandFailure, Request } from "../../ipc/protocol.ts";
import type { Response } from "../../ipc/result.ts";
import type { SessionClipboard } from "../clipboard.ts";
import { checkUnknownFlags, unknownFlagsError } from "../flags.ts";
import type { PublishedState } from "../queries.ts";
import type { createRecordHandler } from "../record/handler.ts";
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
	resolveCommand: (words: string[]) => FlowCommand;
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
	inputHolds: PageInputHolds;
	environment: PageEnvironment;
	target: () => DocumentRoot;
	openLinkedTab?: (url: string) => Promise<string>;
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
	withPage: UsePage;
	withScratchPage: <T>(
		run: (page: Page) => Promise<T>,
		options?: { reuse?: boolean },
	) => Promise<T>;
	withTemporaryContext: <T>(
		run: (context: BrowserContext) => Promise<T>,
	) => Promise<T>;
};
type ContextInvocation = SessionInvocation & BrowserInvocation;
type SessionPageInvocation = ContextInvocation & PageInvocation;
type Inventory = {
	request: Readonly<Request>;
	config: CommandConfig | null;
	listTabs: () => Promise<Response>;
	readOutput: (token: string, offset: number) => Response;
	videoState: Pick<
		SessionCommandServices["videoState"],
		"status" | "directory"
	>;
};
export type RunInventory = Run<Inventory>;
type PageInventory = {
	listFrames: () => Promise<Response>;
	listIntercepts: () => Promise<Response>;
};
type ActionInput = {
	inspect?: Run<Inventory>;
	inspectPage?: Run<PageInventory>;
	args?: z.ZodObject;
	options?: z.ZodObject;
};
export type OperandSyntax = "script" | "expression" | "locator" | "delimited";
type CommandMetadata = {
	syntax?: OperandSyntax;

	actionInputs?: Record<string, ActionInput>;
	description: string;
	usage?: string;
	details?: string;
	args?: z.ZodObject;
	options?: z.ZodObject;
	subcommands?: readonly string[];
	timeoutExempt?: boolean;
	keepsSnapshot?: boolean;
	content?: PageContent;
	effect?: "activate" | "change";
	inputUse?: InputUse;
};

export type PageBehavior = Pick<
	CommandMetadata,
	"effect" | "keepsSnapshot" | "content" | "inputUse"
>;

type Run<Context> = (context: Context) => Response | Promise<Response>;
type Prepared<Context> =
	| {
			ok: true;
			exclusive?: boolean;
			behavior?: PageBehavior;
			inspect?: Run<Inventory>;
			inspectPage?: Run<PageInventory>;
			run: Run<Context>;
	  }
	| CommandFailure;
type Command<Context> = CommandMetadata & {
	prepare: (name: string, argv: string[]) => Prepared<Context>;
};
export type PageCommand = Command<PageInvocation> & {
	scope: "page";
};
type SessionCommand = Command<SessionInvocation> & {
	scope: "session";
};
type InspectionCommand = Command<Inventory> & { scope: "inspect" };
type QueryCommand = Command<PublishedState> & {
	scope: "query";
};
export type BuiltinCommand =
	| PageCommand
	| SessionCommand
	| QueryCommand
	| InspectionCommand;

type GroupMetadata = Pick<
	CommandMetadata,
	"description" | "usage" | "timeoutExempt"
>;
export type CommandGroup = GroupMetadata &
	ReturnType<typeof groupSchema> & {
		scope: "session";
		actions: Record<string, BuiltinCommand | CommandGroup>;
	};

export function sessionCommandGroup(
	metadata: GroupMetadata,
	actions: CommandGroup["actions"],
): CommandGroup {
	return { ...metadata, scope: "session", actions, ...groupSchema(actions) };
}

// Argv handlers receive the original action word. Give each action its own
// argument contract while keeping the handler and its execution scope intact.
export function argvActions(actionInputs: Record<string, ActionInput>) {
	return { actionInputs, ...groupSchema(actionInputs) };
}

function groupSchema(actionInputs: Record<string, unknown>) {
	const subcommands = Object.keys(actionInputs);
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

type ArgvCommand<Context> = CommandMetadata & {
	run: Run<Context>;
	exclusive?: boolean;
};

export function invalidArguments(error: string): CommandFailure {
	return { ok: false, code: "INVALID_ARGUMENTS", exitCode: 2, error };
}

function validateArgv(name: string, argv: string[], spec: ActionInput) {
	const flags = spec.options?.shape ?? {};
	const unknown = checkUnknownFlags(argv, Object.keys(flags));
	if (unknown.length) return invalidArguments(unknownFlagsError(name, unknown));
	const fields = Object.values(spec.args?.shape ?? {});
	const seen = new Set<string>();
	let count = 0;
	for (let i = 0; i < argv.length; i++) {
		const token = argv[i] as string;
		if (!Object.hasOwn(flags, token)) {
			count++;
			continue;
		}
		const option = flags[token];
		if (seen.has(token) && !isVariadic(option))
			return invalidArguments(`Repeated option: ${token}`);
		seen.add(token);
		const field = optionType(option);
		if (!(field instanceof z.ZodBoolean)) {
			const value = argv[i + 1];
			if (value === undefined || value.startsWith("--"))
				return invalidArguments(`Missing value for ${token}.`);
			i++;
		}
	}
	for (const [key, field] of Object.entries(flags))
		if (!seen.has(key) && !field.isOptional())
			return invalidArguments(`Missing required option: ${key}`);
	if (fields.slice(count).some((field) => !field.isOptional()))
		return invalidArguments(
			`Missing required argument. Usage: boathook help ${name}`,
		);
	if (count > fields.length && !isVariadic(fields.at(-1)))
		return invalidArguments(
			"Unexpected positional arguments. Run 'boathook help " +
				name +
				"' for usage.",
		);
}

function argvCommand<Context>({
	run,
	exclusive,
	...metadata
}: ArgvCommand<Context>): Command<Context> {
	return {
		...metadata,
		prepare(name, argv) {
			if (!metadata.syntax) {
				const action = argv[0];
				const inputs = metadata.actionInputs;
				if (inputs && (!action || !Object.hasOwn(inputs, action))) {
					return invalidArguments(`Usage: ${commandUsage(name, metadata)}`);
				}
				const spec: ActionInput | undefined =
					inputs && action ? inputs[action] : metadata;
				const failure = validateArgv(
					name,
					inputs ? argv.slice(1) : argv,
					spec ?? {},
				);
				if (failure) return failure;
				if (spec?.args && !spec.options) {
					const fields = Object.values(spec.args.shape);
					const value = argv[inputs ? 1 : 0];
					if (
						fields.length === 1 &&
						value &&
						!isVariadic(fields[0]) &&
						!fields[0]?.safeParse(value).success
					)
						return invalidArguments(`Invalid argument for ${name}`);
				}
				if (spec?.inspect || spec?.inspectPage)
					return {
						ok: true,
						run,
						inspect: spec.inspect,
						inspectPage: spec.inspectPage,
					};
			}
			return { ok: true, run, exclusive };
		},
	};
}

export function argvPageCommand(
	definition: ArgvCommand<PageInvocation>,
): PageCommand {
	return { ...argvCommand(definition), scope: "page" };
}

export function argvSessionCommand(
	definition: ArgvCommand<SessionInvocation>,
): SessionCommand {
	return { ...argvCommand(definition), scope: "session" };
}

export function argvContextCommand({
	run,
	...definition
}: ArgvCommand<ContextInvocation>): SessionCommand {
	return argvSessionCommand({
		...definition,
		run: (invocation) =>
			invocation.withContext((context) => run({ ...invocation, ...context })),
	});
}

export function argvSessionPageCommand({
	run,
	...definition
}: ArgvCommand<SessionPageInvocation>): SessionCommand {
	return argvContextCommand({
		...definition,
		run: (invocation) =>
			invocation.withPage((page) =>
				runWithPageSource(
					invocation.request,
					definition.content,
					page.identity.id,
					page.page,
					page.target,
					() => run({ ...invocation, ...page }),
				),
			),
	});
}

type Schema = z.ZodObject | undefined;
type ParsedCommand<Context, Args extends Schema, Options extends Schema> = Pick<
	CommandMetadata,
	| "description"
	| "usage"
	| "details"
	| "timeoutExempt"
	| "keepsSnapshot"
	| "content"
	| "effect"
	| "inputUse"
	| "subcommands"
	| "syntax"
> & {
	args?: Args;
	options?: Options;
	alias?: Record<string, string>;
	negated?: readonly string[];
	plan?: (input: Parser.parse.ReturnType<Args, Options>) => {
		exclusive?: boolean;
		behavior?: PageBehavior;
	};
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
			Object.entries(options?.shape ?? {}).flatMap(([key, schema]) => {
				const short = alias?.[key];
				const inverse = negated?.includes(key);
				const entries = [
					[
						flagName(key, short, inverse),
						short ? schema.meta({ ...schema.meta(), inputName: key }) : schema,
					] as const,
				];
				if (short) entries.push([flagName(key, undefined, inverse), schema]);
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

function isVariadic(field: unknown): boolean {
	return optionType(field) instanceof z.ZodArray;
}

function parsedCommand<Context, Args extends Schema, Options extends Schema>({
	args,
	options,
	alias,
	negated,
	plan,
	run,
	...metadata
}: ParsedCommand<Context, Args, Options>): Command<Context> {
	const flags = optionFlags(options, alias, negated);
	return {
		...metadata,
		args,
		options: flags,
		prepare(name, argv) {
			try {
				const boundary =
					metadata.syntax === "delimited" ? argv.indexOf("--") : -1;
				const head = boundary < 0 ? argv : argv.slice(0, boundary);
				const unknown = checkUnknownFlags(head, Object.keys(flags.shape));
				if (unknown.length)
					return invalidArguments(unknownFlagsError(name, unknown));
				let input: Parser.parse.ReturnType<Args, Options>;
				if (boundary < 0) {
					input = parseCommandInput<Args, Options>(argv, args, options, alias);
				} else {
					// Only options reach the flag parser. The delimiter protects literal
					// positionals such as negative indexes and text that starts with --.
					const operands = argv.slice(boundary + 1);
					const keys = Object.keys(args?.shape ?? {});
					if (operands.length > keys.length)
						return invalidArguments("Unexpected positional arguments.");
					const named = Object.fromEntries(
						operands.map((value, index) => [keys[index], value]),
					);
					input = {
						args: args?.parse(named) ?? {},
						options: parseCommandInput<undefined, Options>(
							head,
							undefined,
							options,
							alias,
						).options,
					} as Parser.parse.ReturnType<Args, Options>;
				}
				const { exclusive, behavior } = plan?.(input) ?? {};
				return {
					ok: true,
					exclusive,
					behavior,
					run: (context) => run({ ...context, input }),
				};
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

export function parsedContextCommand<
	Args extends Schema = undefined,
	Options extends Schema = undefined,
>({
	run,
	...definition
}: ParsedCommand<ContextInvocation, Args, Options>): SessionCommand {
	return parsedSessionCommand<Args, Options>({
		...definition,
		run: (invocation) =>
			invocation.withContext((context) => run({ ...invocation, ...context })),
	});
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
	const prefix = command.effect ? "boathook [--observe]" : "boathook";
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
		`${prefix} [--json] --session NAME`,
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
