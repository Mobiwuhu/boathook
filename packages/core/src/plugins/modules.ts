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
			`无法加载插件入口 ${entry}，请检查文件和包依赖。`,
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
			`插件 ${id ?? entry} 的名称或版本无效。`,
		);
	if (value.apiVersion !== PLUGIN_API_VERSION)
		throw new CommandError(
			"PLUGIN_API_UNSUPPORTED",
			typeof value.apiVersion === "number"
				? `插件 ${value.name} 使用 API ${value.apiVersion}，目标版本需要 API ${PLUGIN_API_VERSION}。`
				: `插件 ${value.name} 的 API 版本无效，目标版本需要 API ${PLUGIN_API_VERSION}。`,
		);
	if (
		typeof value.create !== "function" ||
		(value.optionsSchema !== undefined &&
			(!object(value.optionsSchema) ||
				typeof value.optionsSchema.safeParse !== "function"))
	)
		throw new CommandError(
			"INVALID_PLUGIN",
			`插件 ${value.name} 需要同步 create 工厂与有效的 optionsSchema。`,
		);
	return value as BoathookPlugin;
}

function validateInstance(
	value: unknown,
	id: string,
): asserts value is PluginInstance {
	function invalid(detail: string): never {
		throw new CommandError("INVALID_PLUGIN", `插件 ${id} ${detail}。`);
	}

	if (!object(value) || typeof value.then === "function")
		invalid("的 create 必须同步返回插件实例");
	for (const hook of [
		"prepareContext",
		"preparePage",
		"applyOptions",
	] as const) {
		if (value[hook] !== undefined && typeof value[hook] !== "function")
			invalid(`的 ${hook} 必须为函数`);
	}

	if (value.commands !== undefined) {
		if (!Array.isArray(value.commands)) invalid("的 commands 必须为数组");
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
				invalid(
					"包含无效命令，请使用 command.page、command.session 或 command.inspect 声明",
				);
			const words = commandWords({ name: command.name });
			const key = words.join(":");
			if (
				words[0] === "help" ||
				words.some((word) => !pluginIdentifier.test(word)) ||
				names.has(key)
			)
				invalid(`的命令 ${command.name} 无效或重复`);
			names.add(key);
		}
	}

	if (value.reporters !== undefined) {
		if (!Array.isArray(value.reporters)) invalid("的 reporters 必须为数组");
		for (const reporter of value.reporters as unknown[]) {
			if (
				!object(reporter) ||
				typeof reporter.name !== "string" ||
				!reporter.name ||
				typeof reporter.render !== "function"
			)
				invalid("包含无效的报告器");
		}
	}
}

export async function loadProductPlugin(entry: string, id?: string) {
	const plugin = await importProductPlugin(entry, id);
	let instance: PluginInstance;
	let manifest: ReturnType<typeof describePlugin>;
	try {
		instance = plugin.create();
		validateInstance(instance, plugin.name);
		manifest = describePlugin(plugin, instance);
	} catch (error) {
		if (isCommandError(error)) throw error;
		throw new CommandError(
			"INVALID_PLUGIN",
			`插件 ${plugin.name} 创建实例失败。${error instanceof Error ? error.message : String(error)}`,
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
		`请检查插件 ${plugin.name} 的 options。${[...new Set(issues)].join("\n")}`,
	);
}
