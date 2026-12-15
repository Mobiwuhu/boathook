import {
	CommandError,
	indexCommands,
	matchCommand,
} from "@boathook/plugin-sdk";
import { resolveCallerPaths } from "../commands/prepare.ts";
import type { PluginManifest } from "./manifest.ts";

export function preparePluginInvocation(
	plugin: PluginManifest,
	words: string[],
	cwd: string,
) {
	const command = matchCommand(
		indexCommands(
			plugin.commands.map((c) => ({ ...c, name: c.path.join(" ") })),
		),
		words,
	)?.command;
	if (!command)
		throw new CommandError(
			"PLUGIN_COMMAND_NOT_FOUND",
			`找不到该子命令，请查看 help plugin ${plugin.id}。`,
		);
	const path = [plugin.id, ...command.path];
	return {
		name: ["plugin", ...path].join(" "),
		cmd: path.join(":"),
		args: resolveCallerPaths(
			words.slice(command.path.length),
			{
				args: command.args,
				flags: command.flags,
				plugin: true,
			},
			cwd,
		),
	};
}
