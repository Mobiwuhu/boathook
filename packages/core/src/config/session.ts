import { resolve } from "node:path";
import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import { z } from "incur";
import { type InstalledPlugin, installedPlugins } from "../plugins/catalog.ts";
import { pluginIdSchema } from "../plugins/manifest.ts";
import {
	importProductPlugin,
	validateRuntimeOptions,
} from "../plugins/modules.ts";
import { milliseconds } from "../runtime/duration.ts";
import { createLogger } from "../runtime/logger.ts";
import { stateRoot } from "../storage/paths.ts";
import {
	configInputSchema,
	fields,
	type loginSchema,
	pluginSchema,
} from "./fields.ts";
import {
	globalSettings,
	type LocalConfig,
	readLocalConfig,
	readLocalConfigSource,
} from "./local.ts";
import { mapSettings, settingAt } from "./settings.ts";
export { configInputSchema };
export type LoginCheck = z.infer<typeof loginSchema>;

const pluginFields = pluginSchema.extend({ source: z.string().optional() });
const savedPluginSchema = pluginFields.refine(
	({ enabled, entry }) => !enabled || entry !== undefined,
	{
		path: ["entry"],
		error: () => t("config.session.enabledPluginsRequireEntryFiles"),
	},
);

const configSchema = configInputSchema.extend({
	projectDir: z.string(),
	defaulted: z.array(z.string()),
	overrides: z.strictObject({
		fields: z.array(z.string()),
		plugins: z.union([z.literal("all"), z.array(pluginIdSchema)]),
	}),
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

function revisionConfig(value: z.infer<typeof configSchema>): SessionConfig {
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
		throw new CommandError(
			"INVALID_CONFIG",
			t("config.session.pleaseProvideValidConfigurationJson"),
		);
	}
	const result = configInputSchema.safeParse(parsed);
	if (!result.success)
		throw new CommandError(
			"INVALID_CONFIG",
			t("config.session.invalidConfigurationField", {
				prettifyError: z.prettifyError(result.error),
			}),
		);
	return result.data;
}

export function resolveLogin(
	login: LoginCheck | undefined,
	projectDir?: string,
) {
	if (!login) return;
	return { ...login, check: resolve(projectDir ?? stateRoot(), login.check) };
}

export type StartOptions = {
	url?: string;
	headed?: boolean;
	template?: string;
	pluginIds?: string[];
	config?: ConfigInput;
	editingTemplate?: boolean;
};

export async function resolveConfig(
	input: ConfigInput,
	projectDir = process.cwd(),
	local?: LocalConfig,
) {
	return resolveStartConfig(
		local ?? (await readLocalConfig()),
		{ config: input },
		undefined,
		projectDir,
	);
}

export async function resolveStartConfig(
	local: LocalConfig,
	options: StartOptions,
	previous?: SessionConfig,
	projectDir = process.cwd(),
): Promise<SessionConfig> {
	const saved = options.config === undefined ? previous : undefined;
	const input = { ...options.config };
	if (options.url !== undefined)
		input.session = { ...input.session, startUrl: options.url };
	if (options.headed !== undefined)
		input.browser = { ...input.browser, headed: options.headed };
	if (options.editingTemplate)
		local = { ...local, session: { ...local.session, stopIfIdleFor: "1d" } };

	// Persist each effective value once. Its origin cannot be inferred from equality.
	const pinned = new Set(saved?.overrides.fields);
	const defaulted: string[] = [];
	const settings: ConfigInput = mapSettings(fields, (field, path) => {
		if (field.policy === "global" || field === fields.plugins) return;
		const value = settingAt(input, path);
		if (value !== undefined) {
			pinned.add(path);
			return value;
		}
		if (saved && (field.policy === "snapshot" || pinned.has(path))) {
			if (saved.defaulted.includes(path)) defaulted.push(path);
			return settingAt(saved, path);
		}
		const inherited = settingAt(local, path);
		if (inherited !== undefined) return inherited;
		if (field.fallback !== undefined) defaulted.push(path);
		return field.fallback;
	});
	const retention = settings.artifacts?.retention;
	if (retention?.default) {
		for (const key of ["screenshots", "traces", "videos"] as const) {
			if (retention[key] !== undefined) continue;
			retention[key] = retention.default;
			defaulted.push(`artifacts.retention.${key}`);
		}
	}
	const ids =
		saved?.overrides.plugins ??
		(input.plugins?.length === 0
			? "all"
			: (input.plugins ?? []).map((plugin) => plugin.id));
	const plugins = await resolvePlugins(
		local,
		ids,
		saved?.plugins ?? input.plugins ?? [],
		saved ? undefined : projectDir,
	);
	const config = configSchema.parse({
		...settings,
		projectDir: saved?.projectDir ?? projectDir,
		defaulted: defaulted.sort(),
		overrides: { fields: [...pinned].sort(), plugins: ids },
		plugins,
	});
	config.login = resolveLogin(
		config.login,
		pinned.has("login") ? config.projectDir : undefined,
	);
	return revisionConfig(config);
}

export function launchSettings(config: SessionConfig) {
	const stop = config.session?.stopIfIdleFor;
	return {
		url: config.session?.startUrl,
		headed: config.browser?.headed,
		idleTimeout: stop ? milliseconds(stop) / 1000 : 0,
	};
}

export function commandTimeoutMs(config: SessionConfig) {
	const timeout = config.commands?.timeout;
	return timeout ? milliseconds(timeout) : undefined;
}

export function templateConfig(
	config: SessionConfig,
	startUrl: string,
	probe = false,
) {
	const { revision: _revision, ...saved } = config;
	return revisionConfig({
		...saved,
		session: {
			...saved.session,
			startUrl,
			...(probe && { stopIfIdleFor: undefined }),
		},
		...(probe && { browser: { ...saved.browser, headed: false } }),
	});
}

async function resolvePlugins(
	local: LocalConfig,
	ids: SessionConfig["overrides"]["plugins"],
	selected: PluginSpec[],
	projectDir?: string,
) {
	if (ids === "all") return selected;
	const global = new Map(local.plugins?.map((p) => [p.id, p]));
	const session = new Map(selected.map((p) => [p.id, p]));
	const pinned = new Set(ids);
	const logger = createLogger();
	const plugins: PluginSpec[] = [];
	let installed: ReadonlyMap<string, InstalledPlugin> | undefined;
	for (const id of new Set([...global.keys(), ...pinned])) {
		// Even a skipped session plugin must mask a global plugin with the same ID.
		const spec = pinned.has(id) ? session.get(id) : global.get(id);
		if (!spec) continue;
		const directory = pinned.has(id) ? projectDir : stateRoot();
		if (!directory || !spec.enabled) {
			// A disabled relative entry can be enabled later, after this ID has been pinned.
			if (directory && spec.entry?.startsWith(".")) {
				plugins.push({
					...spec,
					source: spec.entry,
					entry: resolve(directory, spec.entry),
				});
				continue;
			}
			plugins.push(spec);
			continue;
		}
		if (!spec.entry) installed ??= await installedPlugins();
		const resolved = await resolvePluginSpec(spec, directory, installed);
		if (resolved) plugins.push(resolved);
		else {
			logger.warn(
				spec.entry
					? t("config.session.cannotFindPluginEntrySkippingPlease", {
							id: spec.id,
							entry: spec.entry,
						})
					: t("config.session.cannotFindPluginPackageSkippingPlease", {
							id: spec.id,
						}),
			);
		}
	}
	assertUniqueEntries(plugins);
	return plugins;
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
		throw new CommandError(
			"INVALID_CONFIG",
			t("config.session.pluginEntryCanOnlyBeDeclared"),
		);
}

export async function changePluginState(
	config: SessionConfig,
	id: string,
	enabled: boolean,
): Promise<SessionConfig> {
	if (!pluginIdSchema.safeParse(id).success)
		throw new CommandError(
			"INVALID_PLUGIN_ID",
			t("config.session.invalidPluginId", { id }),
			2,
		);
	const current = config.plugins.find((spec) => spec.id === id);
	if (!enabled && !current)
		throw new CommandError(
			"PLUGIN_NOT_ENABLED",
			t("config.session.thisSessionDoesNotHavePlugin", { id }),
		);
	const ids = config.overrides.plugins;
	const pinned = ids === "all" || ids.includes(id);
	if (current?.enabled === enabled)
		return pinned ? config : overridePlugin(config, current);
	const candidate = { ...current, id, enabled };
	const updated = enabled
		? await resolvePluginSpec(
				candidate,
				pinned ? config.projectDir : stateRoot(),
				candidate.entry ? undefined : await installedPlugins(),
			)
		: candidate;
	if (!updated)
		throw new CommandError(
			candidate.entry ? "PLUGIN_ENTRY_NOT_FOUND" : "PLUGIN_NOT_INSTALLED",
			candidate.entry
				? t("config.session.cannotFindPluginEntryPleaseCheck", {
						id,
						entry: candidate.entry,
					})
				: t("config.session.cannotFindPluginPackagePleaseInstall", { id }),
		);
	return overridePlugin(config, updated);
}

// Persist the fact that a user selected this ID, even if its value happens to match the global one.
export function overridePlugin(
	config: SessionConfig,
	updated: PluginSpec,
): SessionConfig {
	const { revision: _revision, overrides, ...saved } = config;
	const plugins = new Map(config.plugins.map((spec) => [spec.id, spec]));
	plugins.set(updated.id, updated);
	const next = [...plugins.values()];
	assertUniqueEntries(next);
	return revisionConfig({
		...saved,
		plugins: next,
		overrides: {
			...overrides,
			plugins:
				overrides.plugins === "all"
					? "all"
					: [...new Set([...overrides.plugins, updated.id])],
		},
	});
}

export async function requireLoginCheckFile(login?: LoginCheck): Promise<void> {
	if (login && !(await Bun.file(login.check).exists()))
		throw new CommandError(
			"LOGIN_CHECK_NOT_FOUND",
			t("config.session.missingLoginCheckScriptPleaseCheck"),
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
		throw new CommandError(
			"PLUGIN_NOT_ENABLED",
			t("config.session.thisSessionDoesNotHavePlugin", { id }),
		);
	return { revision: config.revision, plugin, ...state };
}

export async function inspectSettings(
	sessionPath: string,
	config: SessionConfig,
) {
	const source = await readLocalConfigSource();
	const local = await readLocalConfig(source).then(
		(value) => ({ value, error: undefined }),
		(error: Error) => ({
			value: { language: source.language },
			error: error.message,
		}),
	);
	const globals = globalSettings(local.value);
	return mapSettings(fields, (field, path) => {
		const { policy, applies } = field;
		if (field === fields.plugins)
			return {
				policy,
				applies,
				scope: "session",
				inherit: config.overrides.plugins !== "all",
				overrides: config.overrides.plugins,
			};
		const global = policy === "global";
		const value = settingAt(global ? globals : config, path);
		const defaulted = global
			? settingAt(local.value, path) === undefined
			: value === undefined || config.defaulted.includes(path);
		const error = global && local.error && defaulted ? local.error : undefined;
		const pathSource = global ? source.path : sessionPath;
		return {
			policy,
			applies,
			scope: global ? "global" : "session",
			source: defaulted && !error ? "default" : pathSource,
			...(!global && { overridden: config.overrides.fields.includes(path) }),
			...(field.sensitive
				? { configured: !defaulted }
				: { value: value ?? null }),
			...(error && { error }),
		};
	});
}
