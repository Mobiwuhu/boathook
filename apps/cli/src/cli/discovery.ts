import {
	commandDescriptions,
	installedPlugins,
	sessionPluginManifests,
} from "@boathook/core";
import { longFlag } from "./options.ts";
import type { CommandTarget } from "./parse.ts";
import { pluginSwitches } from "./plugins.ts";
import { createProgram } from "./program.ts";

type Properties = {
	properties?: Record<string, boolean | { description?: string }>;
	required?: string[];
};
export type CommandDescription = {
	name: string;
	description: string;
	scope?: "session" | "page";
	usage?: string;
	flags?: string[];
	subcommands?: readonly string[];
	schema?: { args?: Properties; options?: Properties };
};

const controls: CommandDescription[] = [
	{
		name: "batch",
		description: "在同一会话顺序执行一组命令",
		usage: "boathook --session NAME batch FILE [--continue-on-error]",
		flags: ["--file", "--continue-on-error"],
	},
	{
		name: "plugin",
		description: "安装、启停和调用插件",
		usage:
			"boathook plugin ls | install SOURCE | ID help\nboathook --session NAME plugin ls | enable ID | disable ID | ID COMMAND",
	},
	{ name: "plugin ls", description: "列出已安装或会话启用的插件" },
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

async function describeProductCommands(): Promise<CommandDescription[]> {
	const program = createProgram(false);
	let output = "";
	const complete = process.env.COMPLETE;
	// Incur selects its completion entry point from COMPLETE even with explicit argv.
	delete process.env.COMPLETE;
	try {
		await program.serve(["--format", "json", "--llms-full"], {
			stdout: (chunk) => {
				output += chunk;
			},
			exit: () => {},
		});
	} finally {
		if (complete !== undefined) process.env.COMPLETE = complete;
	}
	return (JSON.parse(output) as { commands: CommandDescription[] }).commands;
}

export async function describeCommands({
	session,
	timeout,
	useInstalledOnError = false,
}: Pick<CommandTarget, "session" | "timeout"> & {
	useInstalledOnError?: boolean;
} = {}): Promise<CommandDescription[]> {
	const product = await describeProductCommands();
	const roots = new Set(product.map(({ name }) => name.split(" ")[0]));
	const pages = commandDescriptions.filter(({ name }) => !roots.has(name));
	const activePlugins = session
		? await sessionPluginManifests(session, timeout).catch((error: unknown) => {
				if (!useInstalledOnError) throw error;
			})
		: undefined;
	const plugins = activePlugins ?? [...(await installedPlugins()).values()];
	const pluginCommands = plugins.flatMap(({ id, commands }) =>
		commands.map(({ path, summary, usage, args, flags, scope }) => ({
			name: ["plugin", id, ...path].join(" "),
			description: summary,
			usage,
			scope,
			schema: { args, options: flags },
		})),
	);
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
	if (cmd === "help" || cmd.startsWith("-")) {
		const name = words.join(" ");
		return {
			name,
			matches: commands.filter(
				({ name: path }) =>
					!name || path === name || path.startsWith(`${name} `),
			),
		};
	}
	const invocation = [cmd, ...words].join(" ");
	const declaration = commands
		.filter(
			({ name }) => invocation === name || invocation.startsWith(`${name} `),
		)
		.sort((a, b) => b.name.length - a.name.length)[0];
	return declaration
		? { name: declaration.name, matches: [declaration] }
		: helpFor(commands, "help", [cmd, ...words]);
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
