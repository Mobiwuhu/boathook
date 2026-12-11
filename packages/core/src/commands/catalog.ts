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

export function builtinCommand(name: string): BuiltinCommand | undefined {
	return Object.hasOwn(commands, name) ? commands[name as Command] : undefined;
}

const emptySchema = z.object({});
const schemaOptions = { io: "input", unrepresentable: "any" } as const;
export const commandDescriptions = Object.entries(commands).map(
	([name, command]) => ({
		name,
		description: command.description,
		scope: command.scope === "query" ? "session" : command.scope,
		target: command.target,
		usage: commandUsage(name, command),
		flags: Object.keys(command.options?.shape ?? {}),
		subcommands: command.subcommands,
		schema: {
			args: z.toJSONSchema(command.args ?? emptySchema, schemaOptions),
			options: z.toJSONSchema(command.options ?? emptySchema, schemaOptions),
		},
	}),
);
