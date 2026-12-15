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
// Flow steps can inspect their enclosing session. The CLI owns the named
// session status command and also supports stopped sessions.
const publishedCommands = Object.entries(commands).filter(
	([name]) => name !== "status",
);
export const BUILTIN_COMMANDS: ReadonlySet<string> = new Set(
	publishedCommands.map(([name]) => name),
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

type Input = Pick<BuiltinCommand, "args" | "options">;
const inputSchemas = new Map<Input, ReturnType<typeof commandSchema>>();
export function inputSchema(definition: Input) {
	const cached = inputSchemas.get(definition);
	if (cached) return cached;
	const schema = commandSchema(definition);
	inputSchemas.set(definition, schema);
	return schema;
}

type CatalogEntry = (typeof commands)[Command];

function describeActions(name: string, command: CatalogEntry) {
	const inputs: Record<string, Input | BuiltinCommand> | undefined =
		"actions" in command ? command.actions : command.actionInputs;
	if (!inputs) return;
	const lines = command.usage
		?.split("\n")
		.filter((line) => line.startsWith("boathook "));
	return Object.fromEntries(
		Object.entries(inputs).map(([action, definition]) => {
			const path = [name, action].join(" ");
			const scope = "scope" in definition ? definition.scope : command.scope;
			const description =
				"description" in definition
					? definition.description
					: command.description;
			const synopsis = lines?.find(
				(line) => line.includes(` ${path} `) || line.endsWith(` ${path}`),
			);
			const usage =
				("usage" in definition ? definition.usage : undefined) ??
				synopsis ??
				commandUsage(path, { ...definition, description });
			return [
				action,
				{
					name: path,
					description,
					usage,
					scope: scope === "query" ? "session" : scope,
					flags: Object.keys(definition.options?.shape ?? {}),
					schema: inputSchema(definition),
				} as const,
			];
		}),
	);
}

export const commandDescriptions = publishedCommands.map(([name, command]) => ({
	name,
	description: command.description,
	scope: command.scope === "query" ? "session" : command.scope,
	usage: commandUsage(name, command),
	flags: Object.keys(command.options?.shape ?? {}),
	subcommands: command.subcommands,
	actions: describeActions(name, command),
	schema: inputSchema(command),
}));

// Only a declared inventory action is passive. For example, "list" can
// also be a value entered on a page or the name of a flow being executed.
export function countsAsUse(cmd: string, args: readonly string[]) {
	const action = args[0];
	return (
		!action ||
		!["list", "count", "status"].includes(action) ||
		!builtinCommand(cmd)?.subcommands?.includes(action)
	);
}
