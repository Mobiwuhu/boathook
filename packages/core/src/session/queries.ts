import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import { z } from "zod";
import {
	type ConfigInput,
	configInspectionSchema,
	configSummary,
	inspectConfig,
	inspectSettings,
	resolveConfig,
	validateConfigPlugins,
} from "../config/session.ts";
import { pluginInfoCommand, runtimeConfigCommand } from "../ipc/protocol.ts";
import { withPluginCatalogLock } from "../plugins/catalog.ts";
import { sessionPluginManifestSchema } from "../plugins/manifest.ts";
import { storage } from "../storage/index.ts";
import { sessionPaths } from "./paths.ts";
import { requireSession, running, sessionCommand } from "./request.ts";

export async function validateStartupConfig(input: ConfigInput) {
	return withPluginCatalogLock(async () => {
		const config = await resolveConfig(input);
		await validateConfigPlugins(config);
		return { valid: true, ...configSummary(config) };
	});
}

export async function inspectSessionConfig(
	name: string,
	id?: string,
	timeout?: number,
) {
	const paths = sessionPaths(name);
	let record = requireSession(paths, name);
	const active = await running(paths);
	const runtime =
		active &&
		(await sessionCommand(
			name,
			{
				command: runtimeConfigCommand,
				input: id ? { id } : {},
				timeout,
				json: true,
			},
			"PLUGIN_COMMAND_FAILED",
		));
	const inspection = runtime
		? configInspectionSchema.parse(runtime.data)
		: inspectConfig(record.config, id);
	if (!id && record.config.revision !== inspection.revision) {
		record = requireSession(paths, name);
		if (record.config.revision !== inspection.revision)
			throw new CommandError(
				"SESSION_BUSY",
				t("session.lock.anotherCommandUpdatingPleaseTryAgain"),
				3,
			);
	}
	const path = storage().session(paths.dir).location;
	const proxy = record.config.browser?.proxy;
	const url = proxy && new URL(proxy.server);
	return {
		path,
		state: active ? "running" : "stopped",
		...(active && { socketPath: paths.socketPath }),
		...inspection,
		...(!id && {
			settings: await inspectSettings(path, record.config),
			proxy: {
				enabled: proxy?.enabled ?? false,
				...(url && {
					server: `${url.protocol}//${url.host}`,
					bypass: proxy.bypass,
				}),
			},
		}),
	};
}

export async function sessionPluginManifests(name: string, timeout?: number) {
	const result = await sessionCommand(
		name,
		{ command: pluginInfoCommand, timeout, json: true },
		"PLUGIN_COMMAND_FAILED",
	);
	return z.array(sessionPluginManifestSchema).parse(result.data);
}
