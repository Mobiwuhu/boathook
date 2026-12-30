import { t } from "@boathook/i18n";
import { indexCommands } from "@boathook/plugin-sdk";
import { z } from "zod";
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
import { defaultTarget, enabledByDefault, type TargetRule } from "./target.ts";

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

export function selectBuiltinCommand(name: string, args: string[]) {
	let definition = roots.get(name)?.definition;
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
				? t("commands.catalog.unknownSubcommand", { name, action, usage })
				: t("commands.catalog.usage", { usage }),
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
	target?: TargetRule;
	sessionWhen?: string;
	syntax?: BuiltinCommand["syntax"];
	flags: string[];
	subcommands?: readonly string[];
	actions?: Record<string, CommandDescription>;
	schema: ReturnType<typeof commandSchema>;
};

// The compiled CLI can check a conditional target without importing the handler.
// The daemon always resolves it from the actual validated command input.
function describeTarget(command: BuiltinCommand): TargetRule {
	const rule = command.target ?? defaultTarget(command.scope);
	if (typeof rule === "string") return rule;
	return enabledByDefault(inputSchema(command), rule.field)
		? { ...rule, enabledByDefault: true }
		: rule;
}

export function describe(
	name: string,
	command: CatalogEntry,
): CommandDescription {
	const common = {
		name,
		description: command.description,
		syntax: command.syntax,
		usage: commandUsage(name, command),
		flags: Object.keys(command.options?.shape ?? {}),
		schema: inputSchema(command),
	};
	if (!("actions" in command))
		return {
			...common,
			// Published queries and inventory are both read-only in discovery.
			sessionWhen:
				typeof command.access === "object" ? command.access.field : undefined,
			scope:
				typeof command.access === "object"
					? "page"
					: command.access
						? "session"
						: command.scope === "query"
							? "inspect"
							: command.scope,
			target: describeTarget(command),
		};
	return {
		...common,
		subcommands: command.subcommands,
		actions: Object.fromEntries(
			Object.entries(command.actions).map(([action, child]) => [
				action,
				describe(
					/* i18n-technical: Machine-readable syntax or value */ `${name} ${action}`,
					child,
				),
			]),
		),
	};
}

export function commandLeaves<T extends { actions?: Record<string, T> }>(
	commands: T[],
): T[] {
	return commands.flatMap((command) =>
		command.actions ? commandLeaves(Object.values(command.actions)) : [command],
	);
}

export const commandDescriptions = Array.from(
	roots.values(),
	({ name, definition }) => describe(name, definition),
);
