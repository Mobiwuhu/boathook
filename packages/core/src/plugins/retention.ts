import { existsSync } from "node:fs";
import { readFile, realpath, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { ensurePrivateDirectory } from "../files.ts";
import { createLogger } from "../logger.ts";
import { stateRoot } from "../paths.ts";
import { isPathLocked } from "../session/lock.ts";
import {
	listDirectories,
	listSessionRecords,
	readProcess,
} from "../session/store.ts";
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

async function sessionChanging(directory: string): Promise<boolean> {
	if (await isPathLocked(join(directory, "lock"))) return true;
	const pidFile = await readFile(join(directory, "daemon.pid"), "utf8").catch(
		(error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return undefined;
			throw error;
		},
	);
	if (pidFile === undefined) return false;
	const pid = Number(pidFile);
	if (!Number.isSafeInteger(pid) || pid <= 0) return true;
	const running = await readProcess(join(directory, "process.json"));
	if (running?.pid === pid) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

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
			const runs = await listDirectories(join(stateRoot(), "run"));
			// Session changes cross the catalog lock after taking their own locks.
			if ((await Promise.all(runs.map(sessionChanging))).some(Boolean)) return;
			const [installed, sessions] = await Promise.all([
				installedPlugins(),
				listSessionRecords(),
			]);
			const entries = [
				...[...installed.values()].map(({ entry }) => entry),
				...sessions.flatMap(({ config }) =>
					config.plugins.flatMap(({ entry }) => (entry ? [entry] : [])),
				),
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
		createLogger().warn("未能回收未引用的插件安装目录。", {
			error: String(error),
		});
	}
}
