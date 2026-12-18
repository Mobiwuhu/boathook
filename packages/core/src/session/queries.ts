import { z } from "incur";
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
	const { config, idleTimeout, idleTimeoutExplicit } = await requireSession(
		paths,
		name,
	);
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
		: inspectConfig(config, id);
	const proxy = config.proxy;
	const url = proxy && new URL(proxy.server);
	const settings = id
		? undefined
		: await inspectSettings(
				paths.sessionPath,
				config,
				idleTimeout,
				idleTimeoutExplicit,
			);
	return {
		path: paths.sessionPath,
		state: active ? "running" : "stopped",
		...(active && { socketPath: paths.socketPath }),
		...inspection,
		...(!id && {
			settings,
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
