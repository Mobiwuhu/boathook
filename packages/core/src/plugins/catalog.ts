import { realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { CommandError } from "@boathook/plugin-sdk";
import { z } from "incur";
import { readJson, writeRecord } from "../files.ts";
import { stateRoot } from "../paths.ts";
import { withPathLock } from "../session/lock.ts";
import { pluginManifestSchema } from "./manifest.ts";

const installedPluginSchema = pluginManifestSchema.extend({
	entry: z.string(),
	source: z.string(),
});
const installedSchema = z.array(installedPluginSchema);
export type InstalledPlugin = z.infer<typeof installedPluginSchema>;

export const dependenciesSchema = z.object({
	dependencies: z.record(z.string(), z.string()),
});

const lockfileSchema = z.object({
	packages: z.record(z.string(), z.unknown()),
});

export function pluginDirectory(): string {
	return join(stateRoot(), "plugins");
}

export async function installedPlugins(): Promise<
	Map<string, InstalledPlugin>
> {
	const installed = await readJson(
		join(pluginDirectory(), "installed.json"),
		installedSchema,
	);
	return new Map(installed?.map((plugin) => [plugin.id, plugin]));
}

async function packageSource({ entry, source }: InstalledPlugin) {
	const packages = join(pluginDirectory(), "packages");
	const pathFromPackages = relative(packages, entry);
	const [installation] = (
		pathFromPackages.startsWith(`..${sep}`)
			? relative(await realpath(packages), entry)
			: pathFromPackages
	).split(sep);
	if (!installation?.startsWith("pkg-")) return undefined;
	const directory = join(packages, installation);
	const metadata = await readJson(
		join(directory, "package.json"),
		dependenciesSchema,
	);
	const [name] = Object.keys(metadata?.dependencies ?? {});
	if (!name) return undefined;
	if (isAbsolute(source)) {
		// A local archive can be distributed at different paths for each release.
		return [name, source.endsWith(".tgz") ? "local archive" : source];
	}
	const lock = lockfileSchema.parse(
		Bun.JSONC.parse(await Bun.file(join(directory, "bun.lock")).text()),
	);
	const resolution = lock.packages[name];
	if (!Array.isArray(resolution) || typeof resolution[1] !== "string")
		return undefined;
	const resolved = resolution[1];
	if (!resolved) return [name, "https://registry.npmjs.org/"];
	const tarball = new URL(resolved);
	const path = decodeURIComponent(tarball.pathname);
	const packagePath = path.lastIndexOf(`/${name}/-/`);
	return [
		name,
		tarball.origin + (packagePath < 0 ? "/" : path.slice(0, packagePath + 1)),
	];
}

export async function recordInstalledPlugin(
	plugin: InstalledPlugin,
): Promise<void> {
	const directory = pluginDirectory();
	const index = join(directory, "installed.json");
	await withPathLock(directory, join(directory, "install.lock"), async () => {
		const previous = (await readJson(index, installedSchema)) ?? [];
		const existing = previous.find(({ id }) => id === plugin.id);
		if (existing) {
			const [current, candidate] = await Promise.all(
				[existing, plugin].map((item) =>
					packageSource(item).catch(() => undefined),
				),
			);
			if (
				!current ||
				!candidate ||
				current[0] !== candidate[0] ||
				current[1] !== candidate[1]
			) {
				throw new CommandError(
					"PLUGIN_ID_CONFLICT",
					`插件 ID ${plugin.id} 已由 ${existing.source} 使用，无法用 ${plugin.source} 替换。`,
				);
			}
		}
		await writeRecord(index, [
			...previous.filter(({ id }) => id !== plugin.id),
			installedPluginSchema.parse(plugin),
		]);
	});
}
