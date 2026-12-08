import { join } from "node:path";
import { stateRoot } from "../paths.ts";
import { isPathLocked } from "./lock.ts";
import { sessionRuntimePaths } from "./paths.ts";
import { isProcessAlive, readPidFile } from "./process.ts";
import { listDirectories, listSessionRecords, readProcess } from "./store.ts";

async function referencesMayChange(directory: string): Promise<boolean> {
	const paths = sessionRuntimePaths(directory);
	if (await isPathLocked(paths.lockPath)) return true;
	const file = readPidFile(paths.pidPath);
	if (!file) return false;
	if (file.pid === null) return true;
	const published = await readProcess(paths.processPath);
	return published?.pid !== file.pid && isProcessAlive(file.pid);
}

/** Read under the catalog lock. A session preparing references makes the snapshot unavailable. */
export async function readSessionPluginEntries(): Promise<
	string[] | undefined
> {
	const runs = await listDirectories(join(stateRoot(), "run"));
	if ((await Promise.all(runs.map(referencesMayChange))).some(Boolean)) return;
	const sessions = await listSessionRecords();
	return sessions.flatMap(({ config }) =>
		config.plugins.flatMap(({ entry }) => (entry ? [entry] : [])),
	);
}
