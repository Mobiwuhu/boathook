import {
	installedPlugins,
	installPlugin,
	sessionPluginManifests,
	sessionRequest,
	setSessionPluginEnabled,
} from "@boathook/core";
import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import { z } from "zod";
import { local } from "./local.ts";
import { commandCall } from "./operands.ts";
import { writeCommandResponse, writeResult } from "./output.ts";
import type { CommandTarget } from "./parse.ts";

export function createPluginProgram(json: boolean) {
	function toggle(action: "enable" | "disable", description: string) {
		const command = `plugin ${action}`;
		return local(command, {
			description,
			session: "required",
			usage: t("cli.plugins.sessionNameId", { command }),
			args: z.object({ id: z.string().min(1) }),
			async run({ args }, { session }) {
				const result = await setSessionPluginEnabled(
					session,
					args.id,
					action === "enable",
				);
				const status = result.enabled
					? t("cli.plugins.enabled")
					: t("cli.plugins.disabled");
				writeResult(command, result, {
					json,
					session,
					text: /* i18n-technical: Machine-readable syntax or value */ `${result.id}\t${status}${result.restarted ? t("cli.plugins.sessionReconnected") : ""}`,
				});
			},
		});
	}
	return [
		local("plugin install", {
			description: t("cli.plugins.installPluginPackage"),
			usage: t("cli.plugins.pluginInstallSource"),
			args: z.object({ source: z.string().min(1) }),
			async run({ args }) {
				writeResult("plugin install", await installPlugin(args.source), {
					json,
				});
			},
		}),
		local("plugin list", {
			description: t("cli.plugins.listInstalledOrSessionEnabledPlugins"),
			session: "optional",
			timeout: true,
			usage: t("cli.plugins.sessionNamePluginList"),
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
		toggle("enable", t("cli.plugins.enablePluginSession")),
		toggle(
			"disable",
			t("cli.plugins.disableSessionPluginAndRetainConfiguration"),
		),
	];
}

export async function runPluginCommand({
	session,
	args,
	json,
	timeout,
	tab,
	step,
	snapshotId,
	inputHold,
	observe,
	onCommand,
}: CommandTarget & {
	session: string;
	args: string[];
	json: boolean;
	onCommand: (command: string) => void;
}): Promise<boolean> {
	const [id, ...path] = args;
	if (!id)
		throw new CommandError(
			"INVALID_ARGUMENTS",
			t("cli.plugins.useHelpPluginUsage"),
			2,
		);
	const plugins = await sessionPluginManifests(session, timeout);
	const plugin = plugins.find((plugin) => plugin.id === id);
	if (!plugin)
		throw new CommandError(
			"PLUGIN_NOT_ENABLED",
			t("cli.plugins.sessionNotEnabledPlugin", { session, id }),
		);
	const call = commandCall(["plugin", id, ...path], plugin, onCommand, {
		tab,
		snapshotId,
	});
	if (inputHold || observe)
		throw new CommandError(
			"INVALID_ARGUMENTS",
			t("cli.command.inputHoldsAndObservationsRequireBuilt"),
			2,
		);
	const result = await sessionRequest(session, {
		...call,
		cwd: process.cwd(),
		timeout,
		tab,
		...(step !== undefined && { step }),
		snapshotId,
		json: true,
	});
	return writeCommandResponse(
		call.command,
		result,
		{ json, session },
		"PLUGIN_COMMAND_FAILED",
	);
}
