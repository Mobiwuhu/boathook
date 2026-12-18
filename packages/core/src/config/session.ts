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
import {
	browserDefaults,
	chromeSchema,
	type LocalConfig,
	readLocalConfig,
	readLocalConfigSource,
} from "./local.ts";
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
		error: () => t("config.session.enabledPluginsRequireEntryFiles"),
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
	if (
		new Set(result.data.plugins.map(({ id }) => id)).size !==
		result.data.plugins.length
	)
		throw new CommandError(
			"INVALID_CONFIG",
			t("config.session.pluginIdsInConfigurationMustBe"),
		);
	return result.data;
}

export async function resolveConfig(
	input: ConfigInput,
	projectDir = process.cwd(),
	local?: LocalConfig,
): Promise<SessionConfig> {
	const { plugins: declared, url, browser, login, ...commands } = input;
	const defaults = local ?? (await readLocalConfig());
	const chrome = browser?.chrome ?? defaults.browser?.chrome;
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
				? t("config.session.cannotFindPluginEntryPleaseCheck", {
						id,
						entry: candidate.entry,
					})
				: t("config.session.cannotFindPluginPackagePleaseInstall", { id }),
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

export async function prepareStartupConfig(
	input: ConfigInput,
	local?: LocalConfig,
): Promise<SessionConfig> {
	const config = await resolveConfig(input, process.cwd(), local);
	await validateConfigPlugins(config);
	return config;
}

type SessionStartSettings = {
	url?: string;
	headed?: boolean;
	idleTimeout?: number;
	idleTimeoutExplicit?: true;
};

export function resolveStartSettings(
	config: SessionConfig,
	options: SessionStartSettings & { config?: ConfigInput },
	previous: SessionStartSettings | null,
	defaultIdleTimeout: number,
) {
	const explicit =
		options.idleTimeout ??
		(previous?.idleTimeoutExplicit ? previous.idleTimeout : undefined);
	return {
		url:
			options.url ??
			(previous && !options.config
				? previous.url
				: (config.url ?? previous?.url)),
		headed: options.headed ?? previous?.headed ?? false,
		idleTimeout: explicit ?? defaultIdleTimeout,
		idleTimeoutExplicit: explicit === undefined ? undefined : (true as const),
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
	config: SessionConfig,
	idleTimeout: number,
	idleTimeoutExplicit?: true,
) {
	const source = await readLocalConfigSource();
	const retention = await readLocalConfig(source).then(
		(local) => ({ duration: local.session?.deleteIfIdleFor }),
		(error: Error) => ({ duration: undefined, error: error.message }),
	);
	return {
		language: {
			value: source.language ?? "en",
			scope: "global",
			source: source.language ? source.path : "default",
			applies: "request",
		},
		chromeArgs: {
			value: config.chrome?.args ?? [],
			scope: "session",
			source: config.chrome ? sessionPath : "default",
			applies: "startup",
		},
		idleTimeoutSeconds: {
			value: idleTimeout,
			scope: "session",
			source: sessionPath,
			...(idleTimeoutExplicit && { override: "--idle-timeout" }),
			applies: "startup",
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
