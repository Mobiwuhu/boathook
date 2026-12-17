import { existsSync } from "node:fs";
import { realpath, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { t } from "@boathook/i18n";
import { createLogger } from "../runtime/logger.ts";
import { readSessionPluginEntries } from "../session/plugin-references.ts";
import { listDirectories } from "../session/store.ts";
import { ensurePrivateDirectory } from "../storage/files.ts";
import {
	installedPackageDirectory,
	installedPackageName,
	installedPackageResolution,
	installedPlugins,
	pluginDirectory,
	pluginPackageSlot,
	readPackagedPluginManifest,
	withPluginCatalogLock,
} from "./catalog.ts";

async function managedInstallation(directory: string) {
	try {
		const name = await installedPackageName(directory);
		if (!name) return false;
		const [resolution, manifest] = await Promise.all([
			installedPackageResolution(directory, name),
			readPackagedPluginManifest(directory, name),
		]);
		return resolution !== undefined && manifest !== null;
	} catch {
		return false;
	}
}

export async function collectUnusedPluginPackages(): Promise<void> {
	const packages = join(pluginDirectory(), "packages");
	if (!existsSync(packages)) return;
	try {
		await withPluginCatalogLock(async () => {
			ensurePrivateDirectory(packages);
			const sessionEntries = await readSessionPluginEntries();
			const installed = await installedPlugins();
			const entries = [
				...[...installed.values()].map(({ entry }) => entry),
				...sessionEntries,
			];
			const retained = new Set(
				await Promise.all(
					entries.map(async (entry) => {
						const directory = await installedPackageDirectory(entry);
						if (directory) return directory;
						const resolved = await realpath(entry).catch((error: unknown) => {
							if ((error as NodeJS.ErrnoException).code !== "ENOENT")
								throw error;
						});
						return resolved ? installedPackageDirectory(resolved) : undefined;
					}),
				),
			);
			for (const directory of await listDirectories(packages)) {
				if (retained.has(directory) || !pluginPackageSlot(basename(directory)))
					continue;
				if (await managedInstallation(directory))
					await rm(directory, { recursive: true, force: true });
			}
		});
	} catch (error) {
		createLogger().warn(
			t("plugins.retention.failedReleasePluginInstallationDirectoryThat"),
			{
				error: String(error),
			},
		);
	}
}
