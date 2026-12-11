import { resolve } from "node:path";
import { Parser, z } from "incur";
import { CommandError, isCommandError } from "./errors.ts";
import {
	type BoathookPlugin,
	type CommandAttachment,
	type CommandContext,
	type ConfigCommandResult,
	type JsonSuccess,
	PLUGIN_API_VERSION,
	type PluginCommand,
	type Response,
	type SessionCommandContext,
	type SessionPageCommandContext,
} from "./types.ts";

/** Resolve a CLI file argument against the caller's working directory. */
export function callerPath(action?: string) {
	return z.string().meta({ callerPath: action ?? true });
}

export function pluginResponse(data: unknown): JsonSuccess {
	try {
		return {
			ok: true,
			format: "json",
			data: JSON.parse(JSON.stringify(data) ?? "null"),
		};
	} catch {
		throw new CommandError(
			"INVALID_COMMAND_RESULT",
			"命令返回值无法序列化为 JSON。",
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
		};
	}
	return {
		ok: false,
		error: error instanceof Error ? error.message : String(error),
	};
}

type OptionsSchema = z.ZodType | undefined;
type RuntimeOptions<Schema extends OptionsSchema> = Schema extends z.ZodType
	? z.output<Schema>
	: unknown;
type StoredOptions<Schema extends OptionsSchema> = Schema extends z.ZodType
	? z.input<Schema>
	: unknown;

type PluginDefinition<Schema extends OptionsSchema> = Omit<
	BoathookPlugin<RuntimeOptions<Schema>, StoredOptions<Schema>>,
	"apiVersion" | "optionsSchema"
> & { optionsSchema?: Schema };

/** Declare a plugin and infer its runtime options from its schema. */
export function definePlugin<Schema extends OptionsSchema = undefined>(
	definition: PluginDefinition<Schema>,
): BoathookPlugin {
	// The host validates the stored JSON against the schema before invoking runtime hooks.
	return { ...definition, apiVersion: PLUGIN_API_VERSION } as BoathookPlugin;
}

type RunInput<Input> = {
	input: Input;
	attach: (attachment: CommandAttachment) => void;
};

type RunAction<Input, Options> =
	| {
			scope: "page";
			target?: never;
			run: (context: CommandContext<Options> & RunInput<Input>) => unknown;
			configure?: never;
	  }
	| {
			scope: "session";
			target: "page";
			run: (
				context: SessionPageCommandContext<Options> & RunInput<Input>,
			) => unknown;
			configure?: never;
	  }
	| {
			scope: "session";
			target?: never;
			run: (
				context: SessionCommandContext<Options> & RunInput<Input>,
			) => unknown;
			configure?: never;
	  };

type ConfigureAction<Input, Stored> = {
	scope?: never;
	target?: never;
	run?: never;
	configure: (context: {
		input: Input;
		storedOptions: Stored | undefined;
	}) => ConfigCommandResult<Stored> | Promise<ConfigCommandResult<Stored>>;
};

type CommandDeclaration<Args, Flags> = Pick<
	PluginCommand,
	"name" | "summary" | "usage" | "timeoutExempt"
> & { args?: Args; flags?: Flags };

type RunCommand<Options> = Extract<
	PluginCommand<Options>,
	{ handler: unknown }
>;
type ConfigureCommand<Stored> = Extract<
	PluginCommand<unknown, Stored>,
	{ configure: unknown }
>;

/** Define one argument schema for daemon calls and help. */
export function defineCommand<
	Args extends z.ZodObject | undefined = undefined,
	Flags extends z.ZodObject | undefined = undefined,
	Options = unknown,
>(
	command: CommandDeclaration<Args, Flags> &
		RunAction<Parser.parse.ReturnType<Args, Flags>, Options>,
): RunCommand<Options>;
export function defineCommand<
	Args extends z.ZodObject | undefined = undefined,
	Flags extends z.ZodObject | undefined = undefined,
	_Options = unknown,
	Stored = unknown,
>(
	command: CommandDeclaration<Args, Flags> &
		ConfigureAction<Parser.parse.ReturnType<Args, Flags>, Stored>,
): ConfigureCommand<Stored>;
export function defineCommand<
	Args extends z.ZodObject | undefined = undefined,
	Flags extends z.ZodObject | undefined = undefined,
	Options = unknown,
	Stored = unknown,
>(
	command: CommandDeclaration<Args, Flags> &
		(
			| RunAction<Parser.parse.ReturnType<Args, Flags>, Options>
			| ConfigureAction<Parser.parse.ReturnType<Args, Flags>, Stored>
		),
): PluginCommand<Options, Stored> {
	const { name, summary, usage, timeoutExempt, args, flags } = command;
	function parse(argv: string[]) {
		try {
			return Parser.parse(argv, { args, options: flags });
		} catch {
			throw new CommandError(
				"INVALID_ARGUMENTS",
				`参数无效，请检查用法。
${usage ?? name}`,
			);
		}
	}
	function wrap<Context extends { args: string[] }>(
		run: (
			context: Context & RunInput<Parser.parse.ReturnType<Args, Flags>>,
		) => unknown,
	) {
		return async (context: Context) => {
			const attachments: CommandAttachment[] = [];
			function attach({ name, path, contentType }: CommandAttachment) {
				attachments.push({ name, path: resolve(path), contentType });
			}
			let response: Response;
			try {
				response = pluginResponse(
					await run({ ...context, input: parse(context.args), attach }),
				);
			} catch (error) {
				response = pluginError(error);
			}
			return attachments.length
				? { ...response, attachments: [...attachments] }
				: response;
		};
	}
	const metadata = {
		name,
		summary,
		usage,
		timeoutExempt,
		input: { args, flags },
	};
	const { configure, run, scope, target } = command;
	if (configure && !run && scope === undefined && target === undefined) {
		return {
			...metadata,
			scope: "session",
			configure: async (argv, storedOptions) =>
				configure({ input: parse(argv), storedOptions }),
		};
	}
	if (run && !configure) {
		if (scope === "page" && target === undefined)
			return { ...metadata, scope, handler: wrap(run) };
		if (scope === "session") {
			if (target === "page")
				return { ...metadata, scope, target, handler: wrap(run) };
			if (target === undefined)
				return { ...metadata, scope, handler: wrap(run) };
		}
	}
	throw new Error(
		`Plugin command ${name} requires one scoped run handler or one configure handler.`,
	);
}
