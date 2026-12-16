import {
	commandCall,
	installedPlugins,
	installPlugin,
	sessionPluginManifests,
	sessionRequest,
	setSessionPluginEnabled,
} from "@boathook/core";
import { CommandError } from "@boathook/plugin-sdk";
import { z } from "incur";
import { local } from "./local.ts";
import { writeCommandResponse, writeResult } from "./output.ts";

export function createPluginProgram(json: boolean) {
	function toggle(action: "enable" | "disable", description: string) {
		const command = `plugin ${action}`;
		return local(command, {
			description,
			session: "required",
			usage: `boathook --session NAME ${command} ID`,
			args: z.object({ id: z.string().min(1) }),
			async run({ args }, { session }) {
				const result = await setSessionPluginEnabled(
					session,
					args.id,
					action === "enable",
				);
				const status = result.enabled ? "已启用" : "已停用";
				writeResult(command, result, {
					json,
					session,
					text: `${result.id}\t${status}${result.restarted ? "，已重开会话" : ""}`,
				});
			},
		});
	}
	return [
		local("plugin install", {
			description: "安装插件包",
			usage: "boathook plugin install SOURCE",
			args: z.object({ source: z.string().min(1) }),
			async run({ args }) {
				writeResult("plugin install", await installPlugin(args.source), {
					json,
				});
			},
		}),
		local("plugin list", {
			description: "列出已安装或会话启用的插件",
			session: "optional",
			timeout: true,
			usage: "boathook [--session NAME] plugin list",
			async run(_, { session, timeout }) {
				const plugins = session
					? await sessionPluginManifests(session, timeout)
					: [...(await installedPlugins()).values()];
				writeResult(
					"plugin list",
					plugins.map(({ commands: _, ...plugin }) => plugin),
					{ json, session },
				);
			},
		}),
		toggle("enable", "为会话启用插件"),
		toggle("disable", "停用会话插件并保留配置"),
	];
}

export async function runPluginCommand({
	session,
	args,
	json,
	timeout,
	tab,
	snapshotId,
	onCommand,
}: {
	session: string;
	args: string[];
	json: boolean;
	timeout?: number;
	tab?: string;
	snapshotId?: string;
	onCommand?: (command: string) => void;
}): Promise<void> {
	const [id, ...path] = args;
	if (!id)
		throw new CommandError(
			"INVALID_ARGUMENTS",
			"Use boathook help plugin for usage.",
			2,
		);
	const plugins = await sessionPluginManifests(session, timeout);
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
		json: true,
	});
	writeCommandResponse(
		name,
		result,
		{ json, session },
		"PLUGIN_COMMAND_FAILED",
	);
}
