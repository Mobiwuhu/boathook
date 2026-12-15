import {
	commandDescriptions,
	installedPlugins,
	sessionPluginManifests,
} from "@boathook/core";
import { indexCommands } from "@boathook/plugin-sdk";
import { longFlag } from "./options.ts";
import type { CommandTarget } from "./parse.ts";
import { pluginSwitches } from "./plugins.ts";
import { createProgram } from "./program.ts";

type Properties = {
	properties?: Record<
		string,
		| boolean
		| { type?: string | string[]; description?: string; enum?: unknown[] }
	>;
	required?: string[];
};
export type CommandDescription = {
	name: string;
	description: string;
	scope?: "session" | "page" | "inspect";
	usage?: string;
	flags?: string[];
	subcommands?: readonly string[];
	actions?: Record<string, CommandDescription>;
	schema?: { args?: Properties; options?: Properties };
};

const controls: CommandDescription[] = [
	{
		name: "plugin",
		description: "安装、启停和调用插件",
		usage:
			"boathook plugin list | install SOURCE\nboathook --session NAME plugin list | enable ID | disable ID | ID COMMAND",
	},
	{ name: "plugin list", description: "列出已安装或会话启用的插件" },
	{
		name: "plugin install",
		description: "安装插件包",
		usage: "boathook plugin install SOURCE",
	},
	...Object.entries(pluginSwitches).map(([name, definition]) => ({
		name: `plugin ${name}`,
		...definition,
		scope: "session" as const,
	})),
	{
		name: "completions",
		description: "生成 Shell 补全脚本",
		usage: "boathook completions bash|zsh|fish",
	},
	{
		name: "help",
		description: "查看命令用法",
		usage: "boathook help [COMMAND]",
	},
	{ name: "version", description: "查看版本", usage: "boathook version" },
];

export function flattenCommands(
	commands: CommandDescription[],
	leavesOnly = false,
): CommandDescription[] {
	return commands.flatMap((command) =>
		command.actions
			? [
					...(leavesOnly ? [] : [command]),
					...flattenCommands(Object.values(command.actions), leavesOnly),
				]
			: [command],
	);
}

export async function describeProductCommands(): Promise<CommandDescription[]> {
	return createProgram(false).map(({ name, description, schema }) => ({
		name,
		description,
		schema,
		flags: commandFlags({ name, description, schema }),
	}));
}

export async function describeCommands({
	session,
	timeout,
	useInstalledOnError = false,
}: Pick<CommandTarget, "session" | "timeout"> & {
	useInstalledOnError?: boolean;
} = {}): Promise<CommandDescription[]> {
	const product = await describeProductCommands();
	const pages = commandDescriptions;
	const activePlugins = session
		? await sessionPluginManifests(session, timeout).catch((error: unknown) => {
				if (!useInstalledOnError) throw error;
			})
		: undefined;
	const plugins = activePlugins ?? [...(await installedPlugins()).values()];
	const pluginCommands = plugins.flatMap(
		({ id, commands, version, apiVersion, optionsSchema }) =>
			commands.map(({ path, summary, usage, args, flags, scope }) => ({
				scope,
				name: ["plugin", id, ...path].join(" "),
				plugin: { id, version, apiVersion, optionsSchema },
				description: summary,
				usage,
				schema: { args, options: flags },
			})),
	);
	indexCommands([
		...product,
		...flattenCommands(pages, true),
		...controls.filter((c) => c.name !== "plugin"),
		...pluginCommands,
	]);
	return [...product, ...pages, ...controls, ...pluginCommands].sort((a, b) =>
		a.name.localeCompare(b.name),
	);
}

export function helpFor(
	commands: CommandDescription[],
	cmd: string,
	args: string[],
): { name: string; matches: CommandDescription[] } {
	const words = args.filter((arg) => arg !== "--help" && arg !== "-h");
	const name = (
		cmd === "help" || cmd.startsWith("-") ? words : [cmd, ...words]
	).join(" ");
	const matches = commands.filter(
		({ name: path }) => !name || path === name || path.startsWith(`${name} `),
	);
	if (!matches.length) {
		const nested = flattenCommands(commands).find((item) => item.name === name);
		if (nested) matches.push(nested);
	}
	// Trailing --help can follow operands. Never treat a misspelled action
	// as a request for the parent group's help.
	if (!matches.length && cmd !== "help" && !cmd.startsWith("-")) {
		const candidates = flattenCommands(commands, true);
		const leaf = candidates.find(
			(item) =>
				name.startsWith(`${item.name} `) &&
				Object.keys(item.schema?.args?.properties ?? {}).length > 0,
		);
		if (leaf) return { name: leaf.name, matches: [leaf] };
	}
	return { name, matches };
}

export function commandFlags(command: CommandDescription): string[] {
	return (
		command.flags ??
		Object.keys(command.schema?.options?.properties ?? {})
			.map(longFlag)
			.filter((word) => /^--[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(word))
	);
}

export function commandHelp(command: CommandDescription): string {
	const fields = Object.entries(command.schema?.options?.properties ?? {});
	const args = Object.keys(command.schema?.args?.properties ?? {});
	const usage =
		command.usage ??
		[
			"boathook",
			command.name,
			...args.map((name) =>
				command.schema?.args?.required?.includes(name)
					? `<${name}>`
					: `[${name}]`,
			),
			...(fields.length ? ["[options]"] : []),
		].join(" ");
	const usageWords = new Set(usage.split(/[\s<>[\]]+/));
	const documented = new Set(
		usage.split("\n").map((line) => line.trimStart().split(/\s+/, 1)[0]),
	);
	return [
		command.description,
		usage,
		...fields.flatMap(([name, field]) => {
			const description =
				typeof field === "object" ? field.description : undefined;
			const flag = name.startsWith("-") ? name : longFlag(name);
			if (documented.has(flag) || (!description && usageWords.has(flag)))
				return [];
			return [description ? `  ${flag}  ${description}` : `  ${flag}`];
		}),
	].join("\n");
}
