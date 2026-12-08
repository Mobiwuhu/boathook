import {
	type ConfigInput,
	configSummary,
	inspectConfig,
	resolveConfig,
	validateConfigPlugins,
} from "../config/session.ts";
import { pluginInfoCommand, runtimeConfigCommand } from "../ipc/protocol.ts";
import { withPluginCatalogLock } from "../plugins/catalog.ts";
import type { PluginManifest } from "../plugins/manifest.ts";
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
	const { config } = await requireSession(paths, name);
	const active = await running(paths);
	const runtime = active
		? JSON.parse(
				(
					await sessionCommand(
						name,
						{
							cmd: runtimeConfigCommand,
							args: id ? [id] : [],
							timeout,
							json: true,
						},
						"PLUGIN_COMMAND_FAILED",
					)
				).data,
			)
		: { ...inspectConfig(config, id), restartRequired: false };
	const proxy = config.proxy;
	const url = proxy && new URL(proxy.server);
	return {
		path: paths.sessionPath,
		state: active ? "running" : "stopped",
		...(active && { socketPath: paths.socketPath }),
		...runtime,
		...(!id && {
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
		{ cmd: pluginInfoCommand, args: [], timeout, json: true },
		"PLUGIN_COMMAND_FAILED",
	);
	return JSON.parse(result.data) as Array<
		PluginManifest & { source?: string; entry: string }
	>;
}
