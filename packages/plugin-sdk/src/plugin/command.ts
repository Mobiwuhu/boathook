import { resolve } from "node:path";
import { type Parser, z } from "incur";
import { t } from "#i18n";
import { CommandError, isCommandError } from "./errors.ts";
import { parseCommandInput } from "./input.ts";
import {
	type BoathookPlugin,
	type CommandAttachment,
	type InspectionContext,
	type JsonSuccess,
	type PageCommandContext,
	PLUGIN_API_VERSION,
	type PluginCommand,
	type PluginInstance,
	type Response,
	type SessionCommandContext,
} from "./types.ts";

/** Resolve a CLI file argument against the caller's working directory. */
export function callerPath(action?: string) {
	return z.string().meta({ callerPath: action ?? true });
}

// Installed plugins can bundle their own copy of the SDK.
const receipt = Symbol.for("@boathook/plugin-sdk/receipt");

function isCommandReceipt(value: unknown): value is JsonSuccess {
	return typeof value === "object" && value !== null && receipt in value;
}

function resolveAttachments(attachments: readonly CommandAttachment[]) {
	return attachments.map(({ name, path, contentType }) => ({
		name,
		path: resolve(path),
		contentType,
	}));
}

export function pluginResponse(
	data: unknown,
	attachments?: readonly CommandAttachment[],
): JsonSuccess {
	if (isCommandReceipt(data)) return data;
	try {
		const response: JsonSuccess = {
			ok: true,
			format: "json",
			data: JSON.parse(JSON.stringify(data) ?? "null"),
		};
		if (attachments?.length)
			response.attachments = resolveAttachments(attachments);
		return Object.defineProperty(response, receipt, { value: true });
	} catch {
		throw new CommandError(
			"INVALID_COMMAND_RESULT",
			t("sdk.command.commandReturnValueCannotBeSerialized"),
			1,
		);
	}
}

export function pluginError(error: unknown): Response {
	if (isCommandError(error)) {
		return {
			ok: false,
			error: error.message,
			code: error.code,
			exitCode: error.exitCode,
			...(error.attachments?.length && {
				attachments: resolveAttachments(error.attachments),
			}),
		};
	}
	return {
		ok: false,
		error: error instanceof Error ? error.message : String(error),
	};
}

type InputSchema = z.ZodObject | undefined;

export type CommandInput<
	Args extends InputSchema,
	Flags extends InputSchema,
> = Parser.parse.ReturnType<Args, Flags>["args"] &
	Parser.parse.ReturnType<Args, Flags>["options"];

type CommandDeclaration<Args, Flags> = Pick<
	PluginCommand,
	"name" | "summary" | "usage"
> & { args?: Args; flags?: Flags };

type PageCommand = Extract<PluginCommand, { scope: "page" }>;
type SessionCommand<Options, Stored> = Extract<
	PluginCommand<Options, Stored>,
	{ scope: "session" }
>;

export type CommandFactory<Options = unknown, Stored = unknown> = {
	inspect<
		Args extends InputSchema = undefined,
		Flags extends InputSchema = undefined,
	>(
		command: CommandDeclaration<Args, Flags> & {
			run(
				context: InspectionContext<CommandInput<Args, Flags>, Options>,
			): unknown;
		},
	): Extract<PluginCommand<Options, Stored>, { scope: "inspect" }>;
	page<
		Args extends InputSchema = undefined,
		Flags extends InputSchema = undefined,
	>(
		command: CommandDeclaration<Args, Flags> & {
			run(context: PageCommandContext<CommandInput<Args, Flags>>): unknown;
		},
	): PageCommand;
	session<
		Args extends InputSchema = undefined,
		Flags extends InputSchema = undefined,
	>(
		command: CommandDeclaration<Args, Flags> & {
			run(
				context: SessionCommandContext<
					CommandInput<Args, Flags>,
					Options,
					Stored
				>,
			): unknown;
		},
	): SessionCommand<Options, Stored>;
};

function compileCommand<
	Args extends InputSchema,
	Flags extends InputSchema,
	Context,
>(
	{ name, summary, usage, args, flags }: CommandDeclaration<Args, Flags>,
	run: (context: Context, input: CommandInput<Args, Flags>) => unknown,
) {
	const duplicate = Object.keys(args?.shape ?? {}).find(
		(key) => flags && Object.hasOwn(flags.shape, key),
	);
	if (duplicate)
		throw new Error(
			t("sdk.command.pluginCommandUsesAsBothAn", { name, duplicate }),
		);
	return {
		name,
		summary,
		usage,
		input: { args, flags },
		prepare(argv: string[]) {
			let input: CommandInput<Args, Flags>;
			try {
				const parsed = parseCommandInput<Args, Flags>(argv, args, flags);
				input = { ...parsed.args, ...parsed.options };
			} catch {
				throw new CommandError(
					"INVALID_ARGUMENTS",
					t("sdk.command.invalidParameterPleaseCheckUsage", {
						usage: usage ?? name,
					}),
				);
			}
			return (context: Context) => run(context, input);
		},
	};
}

function commandFactory<Options, Stored>(): CommandFactory<Options, Stored> {
	return {
		inspect(command) {
			return {
				scope: "inspect",
				...compileCommand(
					command,
					(
						context: Omit<InspectionContext<unknown, Options>, "input">,
						input,
					) => command.run({ ...context, input }),
				),
			};
		},
		page(command) {
			return {
				scope: "page",
				...compileCommand(
					command,
					(context: Omit<PageCommandContext, "input">, input) =>
						command.run({ ...context, input }),
				),
			};
		},
		session(command) {
			return {
				scope: "session",
				...compileCommand(
					command,
					(
						context: Omit<
							SessionCommandContext<unknown, Options, Stored>,
							"input"
						>,
						input,
					) => command.run({ ...context, input }),
				),
			};
		},
	};
}

type OptionsSchema = z.ZodType | undefined;
type RuntimeOptions<Schema extends OptionsSchema> = Schema extends z.ZodType
	? z.output<Schema>
	: unknown;
type StoredOptions<Schema extends OptionsSchema> = Schema extends z.ZodType
	? z.input<Schema>
	: unknown;
type PluginDefinition<Schema extends OptionsSchema> = Pick<
	BoathookPlugin,
	"name" | "version"
> & {
	optionsSchema?: Schema;
	create(context: {
		command: CommandFactory<RuntimeOptions<Schema>, StoredOptions<Schema>>;
	}): PluginInstance<RuntimeOptions<Schema>, StoredOptions<Schema>>;
};

/** Declare a plugin factory with types inferred from its options schema. */
export function definePlugin<Schema extends OptionsSchema = undefined>({
	name,
	version,
	optionsSchema,
	create,
}: PluginDefinition<Schema>): BoathookPlugin {
	return {
		name,
		version,
		optionsSchema,
		apiVersion: PLUGIN_API_VERSION,
		// The host validates stored JSON with optionsSchema before calling the instance.
		create: () => create({ command: commandFactory() }) as PluginInstance,
	};
}
