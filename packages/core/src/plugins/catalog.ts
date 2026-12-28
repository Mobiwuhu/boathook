import { lstatSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import parsePackageArg from "npm-package-arg";
import { z } from "zod";
import { withPathLock } from "../session/lock.ts";
import {
	ensurePrivateDirectory,
	readJson,
	writeRecord,
} from "../storage/files.ts";
import { lockDirectory, stateRoot } from "../storage/paths.ts";
import { pluginManifestFile, pluginManifestSchema } from "./manifest.ts";

const installedPluginSchema = pluginManifestSchema.extend({
	entry: z.string(),
	source: z.string(),
});
const installedSchema = z.array(installedPluginSchema);
export type InstalledPlugin = z.infer<typeof installedPluginSchema>;

const dependenciesSchema = z.object({
	dependencies: z.record(z.string(), z.string()),
});

const lockfileSchema = z.object({
	packages: z.record(z.string(), z.unknown()),
});

export function pluginDirectory(): string {
	return join(stateRoot(), "plugins");
}

export function withPluginCatalogLock<T>(run: () => Promise<T>): Promise<T> {
	return withPathLock(join(lockDirectory(), "plugins.lock"), () => {
		const dir = pluginDirectory();
		if (lstatSync(dir, { throwIfNoEntry: false })) ensurePrivateDirectory(dir);
		return run();
	});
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

export function pluginPackageSlot(name: string): boolean {
	return /^pkg-[a-zA-Z0-9]{6}$/.test(name);
}

export async function installedPackageDirectory(entry: string) {
	const packages = join(pluginDirectory(), "packages");
	const canonicalPackages = await realpath(packages).catch((error: unknown) => {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return packages;
	});
	for (const root of [packages, canonicalPackages]) {
		const [slot, child] = relative(root, entry).split(sep);
		if (slot && child && pluginPackageSlot(slot)) return join(packages, slot);
	}
}

export async function installedPackageName(directory: string) {
	const metadata = await readJson(
		join(directory, "package.json"),
		dependenciesSchema,
	);
	const [name, other] = Object.keys(metadata?.dependencies ?? {});
	if (name && !other && parsePackageArg(name).name === name) return name;
}

export function readPackagedPluginManifest(directory: string, name: string) {
	return readJson(
		join(directory, "node_modules", name, pluginManifestFile),
		pluginManifestSchema,
	);
}

export async function installedPackageResolution(
	directory: string,
	name: string,
) {
	const lock = lockfileSchema.parse(
		Bun.JSONC.parse(await Bun.file(join(directory, "bun.lock")).text()),
	);
	const resolution = lock.packages[name];
	if (
		Array.isArray(resolution) &&
		typeof resolution[0] === "string" &&
		resolution[0].startsWith(`${name}@`)
	)
		return {
			registry: typeof resolution[1] === "string" ? resolution[1] : undefined,
		};
}

async function packageSource({ entry, source }: InstalledPlugin) {
	const directory = await installedPackageDirectory(entry);
	if (!directory) return undefined;
	const name = await installedPackageName(directory);
	if (!name) return undefined;
	if (isAbsolute(source)) {
		// A local archive can be distributed at different paths for each release.
		return [
			name,
			source.endsWith(".tgz") ? t("plugins.catalog.localArchive") : source,
		];
	}
	const resolved = (await installedPackageResolution(directory, name))
		?.registry;
	if (resolved === undefined) return undefined;
	if (!resolved) return [name, "https://registry.npmjs.org/"];
	const tarball = new URL(resolved);
	const path = decodeURIComponent(tarball.pathname);
	const packagePath = path.lastIndexOf(`/${name}/-/`);
	return [
		name,
		tarball.origin + (packagePath < 0 ? "/" : path.slice(0, packagePath + 1)),
	];
}

export async function writeInstalledPlugin(
	plugin: InstalledPlugin,
): Promise<void> {
	const index = join(pluginDirectory(), "installed.json");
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
				t("plugins.catalog.pluginIdAlreadyInUseBy", {
					id: plugin.id,
					source: existing.source,
					source2: plugin.source,
				}),
			);
		}
	}
	await writeRecord(index, [
		...previous.filter(({ id }) => id !== plugin.id),
		installedPluginSchema.parse(plugin),
	]);
}
