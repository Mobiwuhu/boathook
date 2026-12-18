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
import { createLogger } from "../runtime/logger.ts";
import type { SessionRecord } from "../session/store.ts";
import { stateRoot } from "../storage/paths.ts";
import {
	browserSchema,
	configInputSchema,
	loginSchema,
	pluginSchema,
} from "./fields.ts";
import {
	type LocalConfig,
	readIdleDeletionMs,
	readLocalConfig,
	readLocalConfigSource,
} from "./local.ts";
import { commandSettingsSchema } from "./schema.ts";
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

const commandFields = z.object(commandSettingsSchema.shape);
const configSchema = z.strictObject({
	projectDir: z.string(),
	url: z.string().optional(),
	...browserSchema.shape,
	login: loginSchema.optional(),
	commands: commandSettingsSchema,
	// Only record ownership here. The values already live in the committed session snapshot.
	overrides: z.strictObject({
		chromeArgs: z.boolean(),
		stopIfIdleFor: z.boolean(),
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
	local: LocalConfig,
	input?: ConfigInput,
	projectDir = process.cwd(),
) {
	const login = input?.login ?? local.login;
	if (!login) return;
	return {
		...login,
		check: resolve(input?.login ? projectDir : stateRoot(), login.check),
	};
}

export async function resolveConfig(
	input: ConfigInput,
	projectDir = process.cwd(),
	local?: LocalConfig,
): Promise<SessionConfig> {
	const defaults = local ?? (await readLocalConfig());
	const url = input.url ?? defaults.url;
	const login = resolveLogin(defaults, input, projectDir);
	const overrides: SessionConfig["overrides"] = {
		chromeArgs: input.browser?.chrome !== undefined,
		stopIfIdleFor: input.session?.stopIfIdleFor !== undefined,
		plugins:
			input.plugins?.length === 0
				? "all"
				: (input.plugins ?? []).map((p) => p.id),
	};
	return revisionConfig({
		projectDir,
		...(url !== undefined && { url }),
		...defaults.browser,
		...input.browser,
		...(login && { login }),
		commands: commandFields.parse({ ...defaults, ...input }),
		overrides,
		plugins: await resolvePlugins(
			defaults,
			overrides.plugins,
			input.plugins ?? [],
			projectDir,
		),
	});
}

// Local entries are already resolved on a plain reopen. Keep the selected package and its options.
export async function reopenConfig(config: SessionConfig, local: LocalConfig) {
	const ids = config.overrides.plugins;
	if (ids === "all" || (!local.plugins?.length && !config.plugins.length))
		return config;
	const plugins = await resolvePlugins(local, ids, config.plugins);
	const { revision: _revision, ...saved } = config;
	return revisionConfig({ ...saved, plugins });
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

export type StartOptions = Partial<
	Pick<SessionRecord, "url" | "headed" | "template">
> & { pluginIds?: string[]; config?: ConfigInput; editingTemplate?: boolean };

const templateIdleSeconds = 24 * 60 * 60;

export function resolveStartSettings(
	local: LocalConfig,
	options: StartOptions,
	previous: SessionRecord | null,
) {
	const saved = options.config === undefined ? previous : null;
	const defaults = options.editingTemplate
		? templateIdleSeconds
		: (local.session?.stopIfIdleFor ?? 0) / 1000;
	const timeout = options.config?.session?.stopIfIdleFor;
	return {
		url:
			options.url ?? (saved ? saved.url : (options.config?.url ?? local.url)),
		headed:
			options.headed ??
			saved?.headed ??
			options.config?.headed ??
			local.headed ??
			false,
		idleTimeout:
			timeout !== undefined
				? timeout / 1000
				: saved?.config.overrides.stopIfIdleFor
					? saved.idleTimeout
					: defaults,
	};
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
	{ config, idleTimeout }: SessionRecord,
) {
	const source = await readLocalConfigSource();
	const retention = await readIdleDeletionMs(source).then(
		(duration) => ({ duration }),
		(error: Error) => ({ duration: undefined, error: error.message }),
	);
	function startup<T>(value: T | undefined, fallback: T | null = null) {
		return {
			value: value ?? fallback,
			scope: "session",
			source: value === undefined ? "default" : sessionPath,
			applies: "startup",
		};
	}
	return {
		language: {
			value: source.language ?? "en",
			scope: "global",
			source: source.language ? source.path : "default",
			applies: "request",
		},
		chromeArgs: {
			...startup(config.chrome?.args, []),
			overridden: config.overrides.chromeArgs,
			policy: "snapshot",
		},
		idleTimeoutSeconds: {
			...startup(idleTimeout),
			overridden: config.overrides.stopIfIdleFor,
			policy: "restart",
		},
		plugins: {
			scope: "session",
			applies: "startup",
			policy: "restart",
			inherit: config.overrides.plugins !== "all",
			overrides: config.overrides.plugins,
		},
		deleteIfIdleForMs: {
			value: retention.duration ?? null,
			scope: "global",
			source: retention.duration ? source.path : "default",
			applies: "live",
			...("error" in retention && { error: retention.error }),
		},
	};
}
