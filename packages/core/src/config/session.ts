import { join, resolve } from "node:path";
import { CommandError } from "@boathook/plugin-sdk";
import { z } from "incur";
import { type InstalledPlugin, installedPlugins } from "../plugins/catalog.ts";
import { pluginIdSchema } from "../plugins/manifest.ts";
import {
	importProductPlugin,
	validateRuntimeOptions,
} from "../plugins/modules.ts";
import { positiveDurationMs } from "../runtime/duration.ts";
import { createLogger } from "../runtime/logger.ts";
import { DEFAULT_SESSION_IDLE_SECONDS } from "../session/process.ts";
import { readJson } from "../storage/files.ts";
import { stateRoot } from "../storage/paths.ts";
import { commandSettingsSchema } from "./schema.ts";

const pluginSchema = z.strictObject({
	id: pluginIdSchema,
	entry: z.string().min(1).optional(),
	enabled: z.boolean().default(true),
	options: z.json().optional(),
});
const proxySchema = z.strictObject({
	server: z.string().url(),
	enabled: z.boolean().default(true),
	bypass: z.string().optional(),
	username: z.string().optional(),
	password: z.string().optional(),
});
export const loginSchema = z.strictObject({
	check: z.string().min(1),
	input: z.json().optional(),
});
export type LoginCheck = z.infer<typeof loginSchema>;

const chromeArg = z
	.string()
	.regex(
		/^--[a-zA-Z0-9][a-zA-Z0-9_-]*(?:=.*)?$/,
		"请用 --flag 或 --flag=value，每项只传一个参数。",
	)
	.refine((arg) => !arg.includes("\0"), "启动参数不能包含空字符。")
	.refine(
		(arg) =>
			!/^--(?:user-data-dir|profile-directory|remote-debugging-[\w-]+|boathook-instance|headless|user-agent|proxy-server|proxy-bypass-list)(?:=|$)/i.test(
				arg,
			),
		"此参数由 boathook 管理。",
	);
const chromeSchema = z.strictObject({ args: z.array(chromeArg) });
const browserDefaults = z.strictObject({ chrome: chromeSchema.optional() });
const defaultRemoveAfter = "7d";
const localSessionPolicy = z
	.strictObject({
		stopAfter: positiveDurationMs.optional(),
		removeAfter: positiveDurationMs
			.or(z.literal(false))
			.prefault(defaultRemoveAfter),
	})
	.refine(
		({ stopAfter, removeAfter }) =>
			removeAfter === false ||
			removeAfter > (stopAfter ?? DEFAULT_SESSION_IDLE_SECONDS * 1000),
		{
			path: ["removeAfter"],
			message: `删除期限（默认 ${defaultRemoveAfter}）须长于停机期限（默认 1d）。仅停机请将 removeAfter 设为 false。`,
		},
	);
const localConfigSchema = z.strictObject({
	browser: browserDefaults.optional(),
	session: localSessionPolicy.optional(),
});

export async function readLocalConfig(): Promise<
	z.infer<typeof localConfigSchema>
> {
	const path = join(stateRoot(), "config.json");
	try {
		return (await readJson(path, localConfigSchema)) ?? {};
	} catch (error) {
		const detail =
			error instanceof z.ZodError
				? z.prettifyError(error)
				: ((error as NodeJS.ErrnoException).code ?? "请输入有效的 JSON。");
		throw new CommandError(
			"INVALID_CONFIG",
			`无法读取本机配置 ${path}。\n${detail}`,
		);
	}
}

export const configInputSchema = z.strictObject({
	...commandSettingsSchema.shape,
	url: z.string().url().optional(),
	browser: browserDefaults.extend({ proxy: proxySchema.optional() }).optional(),
	login: loginSchema.optional(),
	plugins: z.array(pluginSchema).default([]),
});

const pluginFields = pluginSchema.extend({ source: z.string().optional() });
const savedPluginSchema = pluginFields.refine(
	({ enabled, entry }) => !enabled || entry !== undefined,
	{
		path: ["entry"],
		message: "已启用的插件需要入口文件。",
	},
);

const configSchema = z.strictObject({
	projectDir: z.string(),
	url: z.string().optional(),
	proxy: proxySchema.optional(),
	chrome: chromeSchema.optional(),
	login: loginSchema.optional(),
	commands: commandSettingsSchema,
	plugins: z.array(savedPluginSchema),
});
export const sessionConfigSchema = configSchema.extend({
	revision: z.string(),
});
export type SessionConfig = z.infer<typeof sessionConfigSchema>;
export type ConfigInput = z.infer<typeof configInputSchema>;
export type PluginSpec = SessionConfig["plugins"][number];

export function enabledPluginSpecs(config: SessionConfig) {
	return config.plugins.filter(
		(spec): spec is PluginSpec & { entry: string } =>
			spec.enabled !== false && spec.entry !== undefined,
	);
}

export function revisionConfig(
	value: z.infer<typeof configSchema>,
): SessionConfig {
	return {
		...value,
		revision: new Bun.CryptoHasher("sha256")
			.update(
				JSON.stringify(value, (_key, entry) => {
					if (!entry || typeof entry !== "object" || Array.isArray(entry))
						return entry;
					return Object.fromEntries(
						Object.keys(entry)
							.sort()
							.map((key) => [key, entry[key]]),
					);
				}),
			)
			.digest("hex"),
	};
}

export function parseConfigJson(text: string): ConfigInput {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new CommandError("INVALID_CONFIG", "请输入有效的配置 JSON。");
	}
	const result = configInputSchema.safeParse(parsed);
	if (!result.success)
		throw new CommandError(
			"INVALID_CONFIG",
			`配置字段无效。\n${z.prettifyError(result.error)}`,
		);
	if (
		new Set(result.data.plugins.map(({ id }) => id)).size !==
		result.data.plugins.length
	)
		throw new CommandError("INVALID_CONFIG", "配置中的插件 ID 必须唯一。");
	return result.data;
}

export async function resolveConfig(
	input: ConfigInput,
	projectDir = process.cwd(),
	local?: z.infer<typeof localConfigSchema>,
): Promise<SessionConfig> {
	const { plugins: declared, url, browser, login, ...commands } = input;
	const chrome =
		browser?.chrome ?? (local ?? (await readLocalConfig())).browser?.chrome;
	const logger = createLogger();
	const plugins: PluginSpec[] = [];
	const installed = declared.some(({ enabled, entry }) => enabled && !entry)
		? await installedPlugins()
		: undefined;
	for (const spec of declared) {
		if (!spec.enabled) {
			plugins.push(spec);
			continue;
		}
		const resolved = await resolvePluginSpec(spec, projectDir, installed);
		if (resolved) {
			plugins.push(resolved);
		} else {
			logger.warn(
				spec.entry
					? `找不到插件 ${spec.id} 的入口 ${spec.entry}，已跳过。请检查文件路径或项目依赖。`
					: `找不到插件 ${spec.id} 的安装包，已跳过。请用 boathook plugin install <包名> 安装后重新提交配置。`,
			);
		}
	}
	assertUniqueEntries(plugins);
	return revisionConfig({
		projectDir,
		...(url !== undefined && { url }),
		...(browser?.proxy && { proxy: browser.proxy }),
		...(chrome && { chrome }),
		...(login && {
			login: { ...login, check: resolve(projectDir, login.check) },
		}),
		commands,
		plugins,
	});
}

async function resolvePluginSpec(
	spec: PluginSpec,
	projectDir: string,
	installed?: ReadonlyMap<string, InstalledPlugin>,
): Promise<PluginSpec | undefined> {
	if (spec.entry) {
		try {
			return {
				...spec,
				entry: Bun.resolveSync(spec.entry, projectDir),
				source: spec.source ?? spec.entry,
			};
		} catch {
			return undefined;
		}
	}
	const plugin = installed?.get(spec.id);
	if (plugin && (await Bun.file(plugin.entry).exists())) {
		return { ...spec, entry: plugin.entry, source: plugin.source };
	}
}

function assertUniqueEntries(plugins: PluginSpec[]): void {
	const entries = plugins.flatMap(({ enabled, entry }) =>
		enabled && entry ? [entry] : [],
	);
	if (new Set(entries).size !== entries.length)
		throw new CommandError("INVALID_CONFIG", "同一个插件入口只能声明一次。");
}

export async function changePluginState(
	config: SessionConfig,
	id: string,
	enabled: boolean,
): Promise<SessionConfig> {
	if (!pluginIdSchema.safeParse(id).success)
		throw new CommandError("INVALID_PLUGIN_ID", `无效的插件 ID ${id}。`, 2);
	const current = config.plugins.find((spec) => spec.id === id);
	if (!enabled && !current)
		throw new CommandError("PLUGIN_NOT_ENABLED", `此会话未启用插件 ${id}。`);
	if (current?.enabled === enabled) return config;
	const candidate = { ...current, id, enabled };
	const updated = enabled
		? await resolvePluginSpec(
				candidate,
				config.projectDir,
				candidate.entry ? undefined : await installedPlugins(),
			)
		: candidate;
	if (!updated)
		throw new CommandError(
			candidate.entry ? "PLUGIN_ENTRY_NOT_FOUND" : "PLUGIN_NOT_INSTALLED",
			candidate.entry
				? `找不到插件 ${id} 的入口 ${candidate.entry}。请检查文件路径或项目依赖。`
				: `找不到插件 ${id} 的安装包。请先使用 boathook plugin install <包名> 安装。`,
		);
	const plugins = current
		? config.plugins.map((spec) => (spec.id === id ? updated : spec))
		: [...config.plugins, updated];
	assertUniqueEntries(plugins);
	const { revision: _revision, ...previous } = config;
	return revisionConfig({ ...previous, plugins });
}

export async function requireLoginCheckFile(login?: LoginCheck): Promise<void> {
	if (login && !(await Bun.file(login.check).exists()))
		throw new CommandError(
			"LOGIN_CHECK_NOT_FOUND",
			"找不到 login.check 脚本，请检查路径。",
		);
}

export async function validateConfigPlugins(
	config: SessionConfig,
): Promise<void> {
	await requireLoginCheckFile(config.login);
	await Promise.all(
		enabledPluginSpecs(config).map(async ({ entry, id, options }) => {
			const plugin = await importProductPlugin(entry, id);
			validateRuntimeOptions(plugin, options);
		}),
	);
}

const configSummarySchema = z.object({
	revision: sessionConfigSchema.shape.revision,
	plugins: z.array(pluginFields.omit({ options: true })),
});
const inspectionState = {
	restartRequired: z.boolean(),
	rollbackFailed: z.array(z.string()).optional(),
};
export const configInspectionSchema = z.union([
	configSummarySchema.extend(inspectionState),
	z.object({
		revision: sessionConfigSchema.shape.revision,
		plugin: savedPluginSchema,
		...inspectionState,
	}),
]);

export function configSummary(
	config: SessionConfig,
): z.infer<typeof configSummarySchema> {
	return {
		revision: config.revision,
		plugins: config.plugins.map(({ id, entry, source, enabled }) => ({
			id,
			entry,
			source,
			enabled,
		})),
	};
}

export function inspectConfig(
	config: SessionConfig,
	id?: string,
	rollbackFailed?: string,
): z.infer<typeof configInspectionSchema> {
	const state = {
		restartRequired: rollbackFailed !== undefined,
		...(rollbackFailed !== undefined && { rollbackFailed: [rollbackFailed] }),
	};
	if (!id) return { ...configSummary(config), ...state };
	const plugin = config.plugins.find((spec) => spec.id === id);
	if (!plugin)
		throw new CommandError("PLUGIN_NOT_ENABLED", `此会话未启用插件 ${id}。`);
	return { revision: config.revision, plugin, ...state };
}
