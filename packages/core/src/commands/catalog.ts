import { indexCommands } from "@boathook/plugin-sdk";
import { z } from "incur";
import { artifactsCommands } from "./definitions/artifacts.ts";
import {
	type BuiltinCommand,
	type CommandGroup,
	commandUsage,
} from "./definitions/definition.ts";
import { diagnosticsCommands } from "./definitions/diagnostics.ts";
import { pageCommands } from "./definitions/page.ts";
import { sessionCommands } from "./definitions/session.ts";
import { workflowsCommands } from "./definitions/workflows.ts";

const resources = [
	pageCommands,
	sessionCommands,
	workflowsCommands,
	diagnosticsCommands,
	artifactsCommands,
];
type CatalogEntry = BuiltinCommand | CommandGroup;
const roots = indexCommands(
	resources.flatMap((resource) =>
		Object.entries<CatalogEntry>(resource).map(([name, definition]) => ({
			name,
			definition,
		})),
	),
);
const commands = Array.from(
	roots.values(),
	({ name, definition }) => [name, definition] as const,
);
// Flow steps can inspect their enclosing session. The CLI owns the named
// session status command and also supports stopped sessions.
const publishedCommands = commands.filter(([name]) => name !== "status");
export const BUILTIN_COMMANDS: ReadonlySet<string> = new Set(
	publishedCommands.map(([name]) => name),
);

export function builtinCommand(name: string) {
	return roots.get(name)?.definition;
}

export function selectBuiltinCommand(name: string, args: string[]) {
	let definition = builtinCommand(name);
	if (!definition) return;
	const prefix: string[] = [];
	while ("actions" in definition) {
		const action = args[prefix.length];
		const leaf: CatalogEntry | undefined =
			action && Object.hasOwn(definition.actions, action)
				? definition.actions[action]
				: undefined;
		if (!leaf || !action)
			return invalidSubcommand([name, ...prefix].join(" "), definition, action);
		prefix.push(action);
		definition = leaf;
	}
	return {
		definition,
		args: args.slice(prefix.length),
		prefix,
		failure: undefined,
	};
}

function invalidSubcommand(
	name: string,
	definition: CommandGroup,
	action?: string,
) {
	const usage = commandUsage(name, definition);
	return {
		definition: undefined,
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

export type CommandDescription = {
	name: string;
	description: string;
	usage: string;
	scope?: "session" | "page" | "inspect";
	syntax?: BuiltinCommand["syntax"];
	flags: string[];
	subcommands?: readonly string[];
	actions?: Record<string, CommandDescription>;
	schema: ReturnType<typeof commandSchema>;
};

function publicScope(
	definition: CatalogEntry | Input,
	parent?: CatalogEntry,
): CommandDescription["scope"] {
	if (
		"actions" in definition ||
		("actionInputs" in definition && definition.actionInputs)
	)
		return;
	if ("inspect" in definition || "inspection" in definition) return "inspect";
	// Legacy argv actions with input schemas alone run in the parent handler.
	const handler = "scope" in definition ? definition : parent;
	if (handler && "scope" in handler)
		return handler.scope === "query" ? "session" : handler.scope;
}

function describeActions(
	name: string,
	command: CatalogEntry,
): CommandDescription["actions"] {
	const inputs: Record<string, Input | CatalogEntry> | undefined =
		"actions" in command ? command.actions : command.actionInputs;
	if (!inputs) return;
	const lines = command.usage
		?.split("\n")
		.filter((line) => line.startsWith("boathook "));
	return Object.fromEntries(
		Object.entries(inputs).map(([action, definition]) => {
			const path = [name, action].join(" ");
			const description =
				"description" in definition
					? definition.description
					: command.description;
			const synopsis = lines?.find(
				(line) => line.includes(` ${path} `) || line.endsWith(` ${path}`),
			);
			const usage = commandUsage(path, {
				...definition,
				description,
				usage:
					("usage" in definition ? definition.usage : undefined) ?? synopsis,
			});
			return [
				action,
				{
					name: path,
					syntax: "syntax" in definition ? definition.syntax : undefined,
					description,
					usage,
					scope: publicScope(definition, command),
					flags: Object.keys(definition.options?.shape ?? {}),
					schema: inputSchema(definition),
					...("actions" in definition && {
						subcommands: definition.subcommands,
						actions: describeActions(path, definition),
					}),
				} as const,
			];
		}),
	);
}

export function commandLeaves<T extends { actions?: Record<string, T> }>(
	commands: T[],
): T[] {
	return commands.flatMap((command) =>
		command.actions ? commandLeaves(Object.values(command.actions)) : [command],
	);
}

export const commandDescriptions: CommandDescription[] = publishedCommands.map(
	([name, command]) => ({
		name,
		description: command.description,
		syntax: command.syntax,
		scope: publicScope(command),
		usage: commandUsage(name, command),
		flags: Object.keys(command.options?.shape ?? {}),
		subcommands: command.subcommands,
		actions: describeActions(name, command),
		schema: inputSchema(command),
	}),
);
