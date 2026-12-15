import {
	commandCall,
	installedPlugins,
	installPlugin,
	sessionPluginManifests,
	sessionRequest,
	setSessionPluginEnabled,
} from "@boathook/core";
import { CommandError } from "@boathook/plugin-sdk";
import { writeCommandResponse, writeResult } from "./output.ts";

export const pluginSwitches = {
	enable: {
		description: "为会话启用插件",
		usage: "boathook --session NAME plugin enable ID",
	},
	disable: {
		description: "停用会话插件并保留配置",
		usage: "boathook --session NAME plugin disable ID",
	},
} as const;

export async function runPluginCommand({
	session,
	args,
	json,
	timeout,
	tab,
	snapshotId,
	contentBoundaries,
	maxOutput,
	onCommand,
}: {
	session?: string;
	args: string[];
	json: boolean;
	timeout?: number;
	tab?: string;
	snapshotId?: string;
	contentBoundaries?: boolean;
	maxOutput?: number;
	onCommand?: (command: string) => void;
}): Promise<void> {
	const [id, ...path] = args;
	if (!id || (id === "list" && path.length))
		throw new CommandError(
			"INVALID_ARGUMENTS",
			"Use boathook help plugin for usage.",
			2,
		);
	if (id === "install") {
		const [source] = path;
		if (!source || source.startsWith("-") || path.length !== 1 || session)
			throw new CommandError(
				"INVALID_ARGUMENTS",
				"请使用 boathook plugin install SOURCE。",
			);
		writeResult("plugin install", await installPlugin(source), { json });
		return;
	}
	if (id === "enable" || id === "disable") {
		const command = `plugin ${id}`;
		onCommand?.(command);
		const definition = pluginSwitches[id];
		const [plugin] = path;
		if (!plugin || path.length !== 1)
			throw new CommandError("INVALID_ARGUMENTS", definition.usage, 2);
		if (!session)
			throw new CommandError(
				"SESSION_REQUIRED",
				"请用 --session NAME 选择要操作的会话。",
			);
		const result = await setSessionPluginEnabled(
			session,
			plugin,
			id === "enable",
		);
		const status = result.enabled ? "已启用" : "已停用";
		writeResult(command, result, {
			json,
			session,
			text: `${result.id}\t${status}${result.restarted ? "，已重开会话" : ""}`,
		});
		return;
	}
	if (!session) {
		const installed = await installedPlugins();
		if (id === "list") {
			writeResult(
				"plugin list",
				[...installed.values()].map(
					({ commands: _commands, ...plugin }) => plugin,
				),
				{ json },
			);
			return;
		}
		throw new CommandError(
			"SESSION_REQUIRED",
			"请用 --session NAME 选择要操作的会话。",
		);
	}

	const plugins = await sessionPluginManifests(session, timeout);
	if (id === "list") {
		writeResult(
			"plugin list",
			plugins.map(({ commands: _commands, ...plugin }) => plugin),
			{ json, session },
		);
		return;
	}
	const plugin = plugins.find((plugin) => plugin.id === id);
	if (!plugin)
		throw new CommandError(
			"PLUGIN_NOT_ENABLED",
			`会话 ${session} 未启用插件 ${id}。`,
		);
	const call = commandCall(["plugin", id, ...path], plugin);
	const name = call.command;
	onCommand?.(name);
	const result = await sessionRequest(session, {
		...call,
		cwd: process.cwd(),
		timeout,
		tab,
		snapshotId,
		contentBoundaries,
		maxOutput,
		json: true,
	});
	writeCommandResponse(
		name,
		result,
		{ json, session },
		"PLUGIN_COMMAND_FAILED",
	);
}
