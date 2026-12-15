import { Errors, Parser, z } from "incur";
import type { BrowserContext, Page } from "playwright";
import type { TabState } from "../../browser/tabs.ts";
import type { CommandConfig } from "../../config/schema.ts";
import type { CustomReporterRegistry } from "../../flows/custom-reporter.ts";
import type { FlowRuntime } from "../../flows/runner.ts";
import type { CommandFailure, Request } from "../../ipc/protocol.ts";
import type { Response } from "../../ipc/result.ts";
import { checkUnknownFlags, unknownFlagsError } from "../flags.ts";
import type { PublishedState } from "../queries.ts";
import type { createRecordHandler } from "../record/handler.ts";
import type { TabRegistry } from "../tab.ts";
import type { createTraceRecorder } from "../trace.ts";
import type { createVideoState } from "../video.ts";

type SessionCommandServices = {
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
	page: Page;
	activeTabState: TabState;
	identity: TabState["identity"];
	withPageLifetime: <T>(run: () => T) => Promise<Awaited<T>>;
};
type UsePage = <T>(run: (page: PageInvocation) => T | Promise<T>) => Promise<T>;
type BrowserInvocation = {
	sessionContext: BrowserContext;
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
type ActionInput = { args?: z.ZodObject; options?: z.ZodObject };
type CommandMetadata = {
	actionInputs?: Record<string, ActionInput>;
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
type Prepared<Context> =
	| { ok: true; exclusive?: boolean; run: Run<Context> }
	| CommandFailure;
type Command<Context> = CommandMetadata & {
	prepare: (name: string, argv: string[]) => Prepared<Context>;
};
type PageCommand = Command<PageInvocation> & {
	scope: "page";
};
type SessionCommand = Command<SessionInvocation> & {
	scope: "session";
};
type QueryCommand = Command<PublishedState> & {
	scope: "query";
};
export type BuiltinCommand = PageCommand | SessionCommand | QueryCommand;

export function sessionCommandGroup(
	metadata: Pick<CommandMetadata, "description" | "usage" | "timeoutExempt">,
	actions: Record<string, BuiltinCommand>,
) {
	return {
		...metadata,
		scope: "session" as const,
		actions,
		...groupSchema(actions),
	};
}

// Argv handlers receive the original action word. Give each action its own
// argument contract while keeping the handler and its execution scope intact.
export function argvActions(actionInputs: Record<string, ActionInput>) {
	return { actionInputs, ...groupSchema(actionInputs) };
}

function groupSchema(actionInputs: Record<string, ActionInput>) {
	const subcommands = Object.keys(actionInputs);
	return {
		subcommands,
		args: z.object({
			action: z.enum(subcommands),
			operands: z.array(z.string()).optional(),
		}),
		options: z.object(
			Object.assign(
				{},
				...Object.values(actionInputs).map((input) => input.options?.shape),
			),
		),
	};
}

type ArgvCommand<Context> = CommandMetadata & {
	run: Run<Context>;
	freeform?: boolean;
	exclusive?: boolean;
};

function invalidArguments(error: string): CommandFailure {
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
		const field = option instanceof z.ZodOptional ? option.unwrap() : option;
		if (!(field instanceof z.ZodBoolean)) {
			const value = argv[i + 1];
			if (value === undefined || value.startsWith("--"))
				return invalidArguments(`Missing value for ${token}.`);
			i++;
		}
	}
	if (count > fields.length && !isVariadic(fields.at(-1)))
		return invalidArguments(
			"Unexpected positional arguments. Run 'boathook help " +
				name +
				"' for usage.",
		);
}

function argvCommand<Context>({
	run,
	freeform,
	exclusive,
	...metadata
}: ArgvCommand<Context>): Command<Context> {
	return {
		...metadata,
		prepare(name, argv) {
			if (!freeform) {
				const action = argv[0];
				const inputs = metadata.actionInputs;
				if (inputs && (!action || !Object.hasOwn(inputs, action))) {
					if (
						name === "wait" &&
						action &&
						/^\d+$/.test(action) &&
						argv.length === 1
					)
						return { ok: true, run, exclusive };
					return invalidArguments(`Usage: ${commandUsage(name, metadata)}`);
				}
				const spec = inputs && action ? inputs[action] : metadata;
				const failure = validateArgv(
					name,
					inputs ? argv.slice(1) : argv,
					spec ?? {},
				);
				if (failure) return failure;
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
			invocation.withPage((page) => run({ ...invocation, ...page })),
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
	| "subcommands"
> & {
	args?: Args;
	options?: Options;
	alias?: Record<string, string>;
	negated?: readonly string[];
	exclusive?: (input: Parser.parse.ReturnType<Args, Options>) => boolean;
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
	exclusive,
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
				return {
					ok: true,
					exclusive: exclusive?.(input),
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

export function parsedQueryCommand(
	definition: ParsedCommand<PublishedState, undefined, undefined>,
): QueryCommand {
	return { ...parsedCommand(definition), scope: "query" };
}

export function commandUsage(name: string, command: CommandMetadata): string {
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
