import { randomUUID } from "node:crypto";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { SessionConfig } from "../config/session.ts";
import { pluginDirectory, withPluginCatalogLock } from "../plugins/catalog.ts";
import { ensurePrivateDirectory } from "../storage/files.ts";
import { sessionStore } from "../storage/index.ts";
import type { SessionPaths } from "./paths.ts";
import { isProcessAlive } from "./process.ts";
import { listSessionRecords, readJson, writeRecord } from "./store.ts";

const launchSchema = z.object({ id: z.uuid(), pid: z.int().positive() });
const pendingSchema = z.object({
	ownerPid: z.int().positive().optional(),
	sessionDirectory: z.string(),
	launches: z.array(launchSchema),
	entries: z.array(z.string()),
});
type Launch = z.infer<typeof launchSchema>;
type Pending = z.infer<typeof pendingSchema>;

export type PendingPluginReferences = {
	resolve: (
		load: () => Promise<SessionConfig>,
		previous?: SessionConfig,
	) => Promise<SessionConfig>;
	trackLaunch: (launch: Launch) => Promise<void>;
};

function pluginEntries(config?: SessionConfig): string[] {
	return (config?.plugins ?? []).flatMap(({ entry }) => (entry ? [entry] : []));
}

function pendingDirectory(): string {
	return join(pluginDirectory(), "references");
}

async function unpublishedLaunches(pending: Pending): Promise<Launch[]> {
	const alive = pending.launches.filter(({ pid }) => isProcessAlive(pid));
	if (alive.length === 0) return [];
	try {
		const published = sessionStore(pending.sessionDirectory).endpoint();
		return alive.filter(({ id }) => id !== published?.id);
	} catch {
		return alive;
	}
}

export async function withPendingPluginReferences<T>(
	paths: SessionPaths,
	run: (references: PendingPluginReferences) => Promise<T>,
): Promise<T> {
	const directory = pendingDirectory();
	const path = join(directory, `${randomUUID()}.json`);
	let pending: Pending | undefined;
	try {
		return await run({
			resolve: (load, previous) =>
				withPluginCatalogLock(async () => {
					const config = await load();
					const entries = new Set([
						...(pending?.entries ?? []),
						...pluginEntries(previous),
						...pluginEntries(config),
					]);
					if (entries.size) {
						ensurePrivateDirectory(pluginDirectory());
						ensurePrivateDirectory(directory);
						pending = {
							ownerPid: process.pid,
							sessionDirectory: paths.dir,
							launches: pending?.launches ?? [],
							entries: [...entries],
						};
						await writeRecord(path, pending);
					}
					return config;
				}),
			async trackLaunch(launch) {
				if (!pending) return;
				const next = { ...pending, launches: [...pending.launches, launch] };
				await withPluginCatalogLock(() => writeRecord(path, next));
				pending = next;
			},
		});
	} finally {
		if (pending) {
			const launches = await unpublishedLaunches(pending);
			if (launches.length)
				await writeRecord(path, { ...pending, launches, ownerPid: undefined });
			else await rm(path, { force: true });
		}
	}
}

/** Read pending entries first under the catalog lock. A finished reservation hands off to the saved session. */
export async function readSessionPluginEntries(): Promise<string[]> {
	const directory = pendingDirectory();
	const files = await readdir(directory).catch((error: unknown) => {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	});
	const pending = await Promise.all(
		files
			.filter((name) => name.endsWith(".json"))
			.map(async (name) => {
				const path = join(directory, name);
				const record = await readJson(path, pendingSchema);
				if (!record) return [];
				if (
					(record.ownerPid && isProcessAlive(record.ownerPid)) ||
					(await unpublishedLaunches(record)).length
				)
					return record.entries;
				await rm(path, { force: true });
				return [];
			}),
	);
	const sessions = await listSessionRecords();
	return [
		...pending.flat(),
		...sessions.flatMap(({ config }) => pluginEntries(config)),
	];
}
