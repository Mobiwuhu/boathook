import { z } from "incur";
import { artifactsCommands } from "./definitions/artifacts.ts";
import { type BuiltinCommand, commandUsage } from "./definitions/definition.ts";
import { diagnosticsCommands } from "./definitions/diagnostics.ts";
import { pageCommands } from "./definitions/page.ts";
import { sessionCommands } from "./definitions/session.ts";
import { workflowsCommands } from "./definitions/workflows.ts";

const commands = {
	...pageCommands,
	...sessionCommands,
	...workflowsCommands,
	...diagnosticsCommands,
	...artifactsCommands,
};

export type Command = keyof typeof commands;
export const BUILTIN_COMMANDS: ReadonlySet<string> = new Set(
	Object.keys(commands),
);

export function builtinCommand(name: string) {
	return Object.hasOwn(commands, name) ? commands[name as Command] : undefined;
}

export function selectBuiltinCommand(name: string, args: string[]) {
	const definition = builtinCommand(name);
	if (!definition) return;
	if (!("actions" in definition)) return { definition, args };
	const [action, ...operands] = args;
	const leaf =
		action && Object.hasOwn(definition.actions, action)
			? definition.actions[action]
			: undefined;
	if (leaf && action) return { definition: leaf, args: operands, action };
	const usage = commandUsage(name, definition);
	return {
		failure: {
			ok: false as const,
			code: "INVALID_ARGUMENTS",
			exitCode: 2,
			error: action
				? `Unknown ${name} subcommand: '${action}'. ${usage}`
				: `Usage: ${usage}`,
		},
	};
}

const emptySchema = z.object({});
const schemaOptions = { io: "input", unrepresentable: "any" } as const;
function commandSchema(command: { args?: z.ZodObject; options?: z.ZodObject }) {
	return {
		args: z.toJSONSchema(command.args ?? emptySchema, schemaOptions),
		options: z.toJSONSchema(command.options ?? emptySchema, schemaOptions),
	};
}

const inputSchemas = new Map<
	BuiltinCommand,
	ReturnType<typeof commandSchema>
>();
export function inputSchema(definition: BuiltinCommand) {
	const cached = inputSchemas.get(definition);
	if (cached) return cached;
	const schema = commandSchema(definition);
	inputSchemas.set(definition, schema);
	return schema;
}

export const commandDescriptions = Object.entries(commands).map(
	([name, command]) => ({
		name,
		description: command.description,
		scope: command.scope === "query" ? "session" : command.scope,
		usage: commandUsage(name, command),
		flags: Object.keys(command.options?.shape ?? {}),
		subcommands: command.subcommands,
		schema:
			"actions" in command ? commandSchema(command) : inputSchema(command),
	}),
);
