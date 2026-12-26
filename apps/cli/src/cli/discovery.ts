import { dirname, join } from "node:path";
import {
	commandDescriptions,
	installedPlugins,
	sessionPluginManifests,
} from "@boathook/core";
import { getLanguage, t } from "@boathook/i18n";
import { indexCommands } from "@boathook/plugin-sdk";
import {
	type PluginManifest,
	pluginManifestSchema,
} from "@boathook/plugin-sdk/manifest";
import { readHelpPath } from "./operands.ts";
import { jsonFlag, longFlag } from "./options.ts";
import type { CommandTarget } from "./parse.ts";
import { createProgram } from "./registry.ts";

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

const helpCommand: CommandDescription = {
	name: "help",
	description: t("cli.discovery.viewCommandUsage"),
	usage: t("cli.discovery.helpCommand"),
};

async function localizedCommands(plugin: PluginManifest & { entry: string }) {
	const language = getLanguage();
	if (language === "en") return plugin.commands;
	const manifest = await Bun.file(
		join(dirname(plugin.entry), `boathook.plugin.${language}.json`),
	)
		.json()
		.then((value: unknown) => pluginManifestSchema.safeParse(value))
		.catch(() => undefined);
	if (
		!manifest?.success ||
		manifest.data.id !== plugin.id ||
		manifest.data.version !== plugin.version ||
		manifest.data.apiVersion !== plugin.apiVersion
	)
		return plugin.commands;
	const translations = new Map(
		manifest.data.commands.map((command) => [command.path.join(" "), command]),
	);
	return plugin.commands.map((command) => {
		const translated = translations.get(command.path.join(" "));
		if (!translated) return command;
		const { summary, usage, args, flags } = translated;
		return { ...command, summary, usage, args, flags };
	});
}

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
	return createProgram(false).map(
		({ name, description, schema, scope, usage }) => ({
			scope,
			usage,
			name,
			description,
			schema,
			flags: commandFlags({ name, description, schema }),
		}),
	);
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
	const pluginCommands = (
		await Promise.all(
			plugins.map(async (plugin) => {
				const { id, version, apiVersion, optionsSchema } = plugin;
				return (await localizedCommands(plugin)).map(
					({ path, summary, usage, args, flags, scope }) => ({
						scope,
						name: ["plugin", id, ...path].join(" "),
						plugin: { id, version, apiVersion, optionsSchema },
						description: summary,
						usage,
						schema: { args, options: flags },
					}),
				);
			}),
		)
	).flat();
	indexCommands([
		...product,
		...flattenCommands(pages, true),
		helpCommand,
		...pluginCommands,
	]);
	return [...product, ...pages, helpCommand, ...pluginCommands]
		.map(withUsage)
		.sort((a, b) => a.name.localeCompare(b.name));
}

export function helpFor(
	commands: CommandDescription[],
	cmd: string,
	args: string[],
): { name: string; matches: CommandDescription[] } {
	const words = readHelpPath(args);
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

function usageFor(command: CommandDescription): string {
	const fields = Object.entries(command.schema?.options?.properties ?? {});
	const args = Object.keys(command.schema?.args?.properties ?? {});
	const usage =
		command.usage ??
		[
			"boathook",
			...(command.scope === "session" ? [t("cli.discovery.sessionName")] : []),
			command.name,
			...args.map((name) =>
				command.schema?.args?.required?.includes(name)
					? `<${name}>`
					: `[${name}]`,
			),
			...(fields.length ? ["[options]"] : []),
		].join(" ");
	// Only annotate the synopsis. Examples below it must stay executable.
	const [synopsis = "", ...details] = usage.split("\n\n");
	const annotated = synopsis
		.split("\n")
		.map((line) => {
			// A plugin can supply a shorthand usage and its own local --json.
			const invocation = line.replace(
				/^plugin /,
				`boathook ${t("cli.discovery.sessionName")} plugin `,
			);
			return invocation.replace(
				/^boathook(?: \[--observe\])?(?= )/,
				(prefix) => {
					const global = `${prefix} [${jsonFlag}]`;
					return invocation.startsWith(global) ? prefix : global;
				},
			);
		})
		.join("\n");
	return [annotated, ...details].join("\n\n");
}

function withUsage(command: CommandDescription): CommandDescription {
	const { actions } = command;
	return {
		...command,
		usage: usageFor(command),
		...(actions && {
			actions: Object.fromEntries(
				Object.entries(actions).map(([key, child]) => [key, withUsage(child)]),
			),
		}),
	};
}

export function commandHelp(command: CommandDescription): string {
	const fields = Object.entries(command.schema?.options?.properties ?? {});
	const usage = command.usage ?? usageFor(command);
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
