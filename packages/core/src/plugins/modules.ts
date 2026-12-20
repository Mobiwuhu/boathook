import { t, withLanguage } from "@boathook/i18n";
import {
	type BoathookPlugin,
	CommandError,
	isCommandError,
	PLUGIN_API_VERSION,
	type PluginInstance,
} from "@boathook/plugin-sdk";
import {
	installedPackageDirectory,
	installedPackageName,
	readPackagedPluginManifest,
} from "./catalog.ts";
import {
	assertPluginManifest,
	commandWords,
	describePlugin,
	pluginIdentifier,
	pluginIdSchema,
} from "./manifest.ts";

function object(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function importProductPlugin(entry: string, id?: string) {
	const mod = await import(entry).catch(() => {
		throw new CommandError(
			"PLUGIN_IMPORT_FAILED",
			t("plugins.modules.failedLoadPluginEntryPointPlease", { entry }),
		);
	});
	const value: unknown = mod.default ?? mod;
	if (
		!object(value) ||
		typeof value.name !== "string" ||
		!pluginIdSchema.safeParse(value.name).success ||
		(id !== undefined && value.name !== id) ||
		typeof value.version !== "string" ||
		!value.version
	)
		throw new CommandError(
			"INVALID_PLUGIN",
			t("plugins.modules.invalidPluginNameOrVersion", { id: id ?? entry }),
		);
	if (value.apiVersion !== PLUGIN_API_VERSION)
		throw new CommandError(
			"PLUGIN_API_UNSUPPORTED",
			typeof value.apiVersion === "number"
				? t("plugins.modules.pluginUsesApiButTargetVersion", {
						name: value.name,
						apiVersion: value.apiVersion,
						PLUGIN_API_VERSION,
					})
				: t("plugins.modules.invalidApiVersionPluginTargetVersion", {
						name: value.name,
						PLUGIN_API_VERSION,
					}),
		);
	if (
		typeof value.create !== "function" ||
		(value.optionsSchema !== undefined &&
			(!object(value.optionsSchema) ||
				typeof value.optionsSchema.safeParse !== "function"))
	)
		throw new CommandError(
			"INVALID_PLUGIN",
			t("plugins.modules.pluginRequiresSynchronousCreateFactoryAnd", {
				name: value.name,
			}),
		);
	return value as BoathookPlugin;
}

function validateInstance(
	value: unknown,
	id: string,
): asserts value is PluginInstance {
	function invalid(detail: string): never {
		throw new CommandError(
			"INVALID_PLUGIN",
			t("plugins.modules.plugin", { id, detail }),
		);
	}

	if (!object(value) || typeof value.then === "function")
		invalid(t("plugins.modules.createFunctionMustReturnPluginInstance"));
	for (const hook of [
		"prepareContext",
		"preparePage",
		"applyOptions",
	] as const) {
		if (value[hook] !== undefined && typeof value[hook] !== "function")
			invalid(t("plugins.modules.mustBeFunction", { hook }));
	}

	if (value.commands !== undefined) {
		if (!Array.isArray(value.commands))
			invalid(t("plugins.modules.commandsMustBeAnArray"));
		const names = new Set<string>();
		for (const command of value.commands as unknown[]) {
			if (
				!object(command) ||
				typeof command.name !== "string" ||
				typeof command.summary !== "string" ||
				typeof command.prepare !== "function" ||
				(command.scope !== "page" &&
					command.scope !== "session" &&
					command.scope !== "inspect")
			)
				invalid(t("plugins.modules.containsInvalidCommandsUseCommandPage"));
			const words = commandWords({ name: command.name });
			const key = words.join(":");
			if (
				words[0] === "help" ||
				words.some((word) => !pluginIdentifier.test(word)) ||
				names.has(key)
			)
				invalid(
					t("plugins.modules.invalidOrDuplicateCommand", {
						name: command.name,
					}),
				);
			names.add(key);
		}
	}

	if (value.reporters !== undefined) {
		if (!Array.isArray(value.reporters))
			invalid(t("plugins.modules.reportersMustBeAnArray"));
		for (const reporter of value.reporters as unknown[]) {
			if (
				!object(reporter) ||
				typeof reporter.name !== "string" ||
				!reporter.name ||
				typeof reporter.render !== "function"
			)
				invalid(t("plugins.modules.containsInvalidReporters"));
		}
	}
}

export async function loadProductPlugin(entry: string, id?: string) {
	const plugin = await importProductPlugin(entry, id);
	let instance: PluginInstance;
	let manifest: ReturnType<typeof describePlugin>;
	try {
		// Package manifests describe a stable command contract.
		instance = withLanguage("en", () => plugin.create());
		validateInstance(instance, plugin.name);
		manifest = withLanguage("en", () => describePlugin(plugin, instance));
	} catch (error) {
		if (isCommandError(error)) throw error;
		throw new CommandError(
			"INVALID_PLUGIN",
			t("plugins.modules.failedCreatePluginInstance", {
				name: plugin.name,
				suffix: error instanceof Error ? error.message : String(error),
			}),
		);
	}
	const directory = await installedPackageDirectory(entry);
	if (directory) {
		const declared = await (async () => {
			const name = await installedPackageName(directory);
			return name && (await readPackagedPluginManifest(directory, name));
		})().catch(() => undefined);
		assertPluginManifest(declared, manifest, entry);
	}
	return { plugin, instance, manifest };
}

export function validateRuntimeOptions(
	plugin: BoathookPlugin,
	options: unknown,
): unknown {
	const saved = structuredClone(options);
	if (!plugin.optionsSchema) return saved;
	const result = plugin.optionsSchema.safeParse(
		saved === undefined ? {} : saved,
	);
	if (result.success) return result.data;
	const issues = result.error.issues.map(({ path, message }) =>
		path.length ? `${path.join(".")} ${message}` : message,
	);
	throw new CommandError(
		"INVALID_PLUGIN_OPTIONS",
		t("plugins.modules.pleaseCheckOptionsPlugin", {
			name: plugin.name,
			value: [...new Set(issues)].join("\n"),
		}),
	);
}
