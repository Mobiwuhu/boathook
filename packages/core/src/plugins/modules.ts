import type { BoathookPlugin } from "@boathook/plugin-sdk";
import { CommandError, PLUGIN_API_VERSION } from "@boathook/plugin-sdk";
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

/** Runtime shape validation for a plugin object. */
export function validatePlugin(
	value: unknown,
	sourcePath: string,
): BoathookPlugin | string {
	if (typeof value !== "object" || value === null) {
		return `Plugin at '${sourcePath}' does not export an object.`;
	}

	const obj = value as Record<string, unknown>;

	if (typeof obj.name !== "string" || obj.name.length === 0) {
		return `Plugin at '${sourcePath}' is missing a 'name' string.`;
	}

	if (typeof obj.version !== "string" || obj.version.length === 0) {
		return `Plugin '${obj.name}' at '${sourcePath}' is missing a 'version' string.`;
	}

	if (obj.commands !== undefined) {
		if (!Array.isArray(obj.commands)) {
			return `Plugin '${obj.name}': 'commands' must be an array.`;
		}
		for (let i = 0; i < obj.commands.length; i++) {
			const err = validatePluginCommand(obj.commands[i], obj.name as string, i);
			if (err) return err;
		}
	}

	if (obj.reporters !== undefined) {
		if (!Array.isArray(obj.reporters)) {
			return `Plugin '${obj.name}': 'reporters' must be an array.`;
		}
		for (let i = 0; i < obj.reporters.length; i++) {
			const err = validateCustomReporter(
				obj.reporters[i],
				obj.name as string,
				i,
			);
			if (err) return err;
		}
	}

	if (obj.hooks !== undefined) {
		if (typeof obj.hooks !== "object" || obj.hooks === null) {
			return `Plugin '${obj.name}': 'hooks' must be an object.`;
		}
		const hooks = obj.hooks as Record<string, unknown>;
		for (const key of [
			"init",
			"prepareContext",
			"preparePage",
			"updateOptions",
			"beforeCommand",
			"afterCommand",
			"cleanup",
		]) {
			if (hooks[key] !== undefined && typeof hooks[key] !== "function") {
				return `Plugin '${obj.name}': hooks.${key} must be a function.`;
			}
		}
	}

	return value as BoathookPlugin;
}

function validatePluginCommand(
	cmd: unknown,
	pluginName: string,
	index: number,
): string | null {
	if (typeof cmd !== "object" || cmd === null) {
		return `Plugin '${pluginName}': command at index ${index} must be an object.`;
	}

	const obj = cmd as Record<string, unknown>;

	if (typeof obj.name !== "string" || obj.name.length === 0) {
		return `Plugin '${pluginName}': command at index ${index} is missing a 'name' string.`;
	}

	if (typeof obj.summary !== "string") {
		return `Plugin '${pluginName}': command '${obj.name}' is missing a 'summary' string.`;
	}

	if (obj.usage !== undefined && typeof obj.usage !== "string") {
		return `Plugin '${pluginName}': command '${obj.name}' 'usage' must be a string.`;
	}

	if (
		typeof obj.handler !== "function" &&
		typeof obj.configure !== "function"
	) {
		return `Plugin '${pluginName}': command '${obj.name}' is missing a 'handler' function.`;
	}
	if (obj.handler !== undefined && obj.configure !== undefined) {
		return `Plugin '${pluginName}': command '${obj.name}' requires exactly one handler.`;
	}

	if (obj.scope !== "session" && obj.scope !== "page") {
		return `Plugin '${pluginName}': command '${obj.name}' requires a session or page scope.`;
	}
	if (obj.configure && obj.scope !== "session") {
		return `Plugin '${pluginName}': configuration command '${obj.name}' requires session scope.`;
	}
	if (
		obj.target !== undefined &&
		(obj.target !== "page" ||
			obj.scope !== "session" ||
			typeof obj.handler !== "function")
	) {
		return `Plugin '${pluginName}': command '${obj.name}' may specify target 'page' only with a session handler.`;
	}

	return null;
}

function validateCustomReporter(
	reporter: unknown,
	pluginName: string,
	index: number,
): string | null {
	if (typeof reporter !== "object" || reporter === null) {
		return `Plugin '${pluginName}': reporter at index ${index} must be an object.`;
	}

	const obj = reporter as Record<string, unknown>;

	if (typeof obj.name !== "string" || obj.name.length === 0) {
		return `Plugin '${pluginName}': reporter at index ${index} is missing a 'name' string.`;
	}

	if (typeof obj.render !== "function") {
		return `Plugin '${pluginName}': reporter '${obj.name}' is missing a 'render' function.`;
	}

	return null;
}

function validateProductPlugin(plugin: BoathookPlugin, id = plugin.name): void {
	if (!pluginIdSchema.safeParse(plugin.name).success || plugin.name !== id) {
		throw new CommandError(
			"INVALID_PLUGIN",
			`插件 ${id} 的导出名称不一致或已被保留。`,
		);
	}
	if (plugin.apiVersion !== PLUGIN_API_VERSION) {
		throw new CommandError(
			"PLUGIN_API_UNSUPPORTED",
			`插件 ${id} 必须声明 apiVersion: ${PLUGIN_API_VERSION}。`,
		);
	}
	const names = new Set<string>();
	for (const command of plugin.commands ?? []) {
		if (command.configure && !plugin.hooks?.updateOptions)
			throw new CommandError(
				"INVALID_PLUGIN",
				`插件 ${id} 的配置命令需要 updateOptions 钩子。`,
			);
		const words = commandWords(command);
		const key = words.join(":");
		if (
			words[0] === "help" ||
			words.some((word) => !pluginIdentifier.test(word)) ||
			names.has(key)
		) {
			throw new CommandError(
				"INVALID_PLUGIN",
				`插件 ${id} 的命令 ${command.name} 无效或重复。`,
			);
		}
		names.add(key);
	}
}

export async function loadProductPlugin(entry: string, id?: string) {
	const mod = await import(entry).catch(() => {
		throw new CommandError(
			"PLUGIN_IMPORT_FAILED",
			`无法加载插件入口 ${entry}，请检查文件和包依赖。`,
		);
	});
	const plugin = validatePlugin(mod.default ?? mod, entry);
	if (typeof plugin === "string")
		throw new CommandError("INVALID_PLUGIN", `插件入口无效。 ${plugin}`);
	validateProductPlugin(plugin, id);
	return { plugin, manifest: await describeInstalledPlugin(entry, plugin) };
}

async function describeInstalledPlugin(entry: string, plugin: BoathookPlugin) {
	const actual = describePlugin(plugin);
	const directory = await installedPackageDirectory(entry);
	if (directory) {
		const declared = await (async () => {
			const name = await installedPackageName(directory);
			return name && (await readPackagedPluginManifest(directory, name));
		})().catch(() => undefined);
		assertPluginManifest(declared, actual, entry);
	}
	return actual;
}

function parsePluginOptions(plugin: BoathookPlugin, options: unknown): unknown {
	if (!plugin.optionsSchema) return options;
	const result = plugin.optionsSchema.safeParse(options ?? {});
	if (!result.success) {
		const fields = result.error.issues
			.map(({ path }) => path.join("."))
			.filter(Boolean);
		const detail = fields.length
			? `（${[...new Set(fields)].join("、")}）`
			: "";
		throw new CommandError(
			"INVALID_PLUGIN_OPTIONS",
			`请检查插件 ${plugin.name} 的 options${detail}。`,
		);
	}
	return result.data;
}

export function validateRuntimeOptions(
	plugin: BoathookPlugin,
	options: unknown,
): unknown {
	const parsed = parsePluginOptions(plugin, structuredClone(options));
	plugin.validateRuntime?.(parsed);
	return parsed;
}
