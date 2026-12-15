import {
	commandDescriptions,
	installedPlugins,
	sessionPluginManifests,
} from "@boathook/core";
import { CommandError } from "@boathook/plugin-sdk";
import { longFlag } from "./options.ts";
import type { CommandTarget } from "./parse.ts";
import { pluginSwitches } from "./plugins.ts";
import { createProgram } from "./program.ts";

type Properties = {
	properties?: Record<
		string,
		boolean | { type?: string | string[]; description?: string }
	>;
	required?: string[];
};
export type CommandDescription = {
	name: string;
	description: string;
	scope?: "session" | "page";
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

export async function describeProductCommands(): Promise<CommandDescription[]> {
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
	const pluginCommands = plugins.flatMap(
		({ id, commands, version, apiVersion, optionsSchema }) =>
			commands.map(({ path, summary, usage, args, flags }) => ({
				name: ["plugin", id, ...path].join(" "),
				plugin: { id, version, apiVersion, optionsSchema },
				description: summary,
				usage,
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
	const name = (
		cmd === "help" || cmd.startsWith("-") ? words : [cmd, ...words]
	).join(" ");
	const matches = commands.filter(
		({ name: path }) => !name || path === name || path.startsWith(`${name} `),
	);
	if (!matches.length) {
		const [group, action, ...rest] = name.split(" ");
		const parent = commands.find((item) => item.name === group);
		if (action && !rest.length && parent?.subcommands?.includes(action)) {
			const leaf = parent.actions?.[action];
			if (leaf) matches.push(leaf);
		}
	}
	// Trailing --help can follow operands. Never treat a misspelled action
	// as a request for the parent group's help.
	if (!matches.length && cmd !== "help" && !cmd.startsWith("-")) {
		const candidates = commands.flatMap((command) =>
			command.actions ? Object.values(command.actions) : [command],
		);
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

// Incur ignores surplus operands on fixed-arity commands. Reject them using
// the same schema we publish, before running any management side effects.
export async function validateManagement(name: string, argv: string[]) {
	const spec = (await describeProductCommands()).find(
		(command) => command.name === name,
	);
	if (!spec)
		throw new CommandError("COMMAND_NOT_FOUND", `Unknown command: ${name}`, 2);
	const flags = new Map(
		Object.entries(spec.schema?.options?.properties ?? {}).map(
			([key, field]) => [
				longFlag(key),
				typeof field === "object" ? field.type : undefined,
			],
		),
	);
	const seen = new Set<string>();
	let remaining = Object.keys(spec.schema?.args?.properties ?? {}).length;
	for (let i = 0; i < argv.length; i++) {
		const token = argv[i] as string;
		if (!token.startsWith("-") || token === "-") {
			if (--remaining < 0)
				throw new CommandError(
					"INVALID_ARGUMENTS",
					`Unexpected positional argument for ${name}`,
					2,
				);
			continue;
		}
		const flag = token.split("=", 1)[0] as string;
		const type = flags.get(flag);
		if (!type || (seen.has(flag) && type !== "array"))
			throw new CommandError(
				"INVALID_ARGUMENTS",
				`Unexpected option: ${flag}`,
				2,
			);
		seen.add(flag);
		if (type !== "boolean" && !token.includes("=")) {
			const value = argv[++i];
			if (value === undefined || value.startsWith("--"))
				throw new CommandError(
					"INVALID_ARGUMENTS",
					`Missing value for ${flag}`,
					2,
				);
		}
	}
}
