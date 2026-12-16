import { randomUUID } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { isCommandError } from "@boathook/plugin-sdk";
import { z } from "incur";
import { readLocalConfig } from "../config/session.ts";
import { collectUnusedPluginPackages } from "../plugins/retention.ts";
import { compiledExecutable } from "../runtime/executables.ts";
import { createLogger } from "../runtime/logger.ts";
import { inspectProcess } from "../runtime/process-identity.ts";
import {
	ensurePrivateDirectory,
	readJson,
	writeRecord,
} from "../storage/files.ts";
import { stateRoot } from "../storage/paths.ts";
import { withPathLock } from "./lock.ts";
import { sessionPaths } from "./paths.ts";
import { listDirectories, readSession } from "./store.ts";
import { isPendingLoginSession } from "./templates.ts";
import { readLastUsed } from "./usage.ts";

const registration = z.object({
	pid: z.int().positive(),
	id: z.uuid(),
	revision: z.uuid(),
});
const workerFlag = "--boathook-retention";
const minute = 60_000;
type RemoveExpired = (name: string) => Promise<boolean>;

function registry() {
	const dir = join(stateRoot(), "run");
	const file = join(dir, "retention.json");
	return {
		dir,
		file,
		lock: join(dir, "retention.lock"),
		read: () => readJson(file, registration),
	};
}

// Only registration is serialized. A parent never waits on a scan or on
// another session's lock. A new start also invalidates a pending idle exit.
export async function ensureRetentionWorker() {
	const owner = registry();
	await withPathLock(owner.lock, async () => {
		const current = await owner.read();
		const identity = current && inspectProcess(current.pid);
		const revision = randomUUID();
		if (
			current &&
			identity?.hasArgument(workerFlag) &&
			identity.hasArgument(current.id)
		) {
			await writeRecord(owner.file, { ...current, revision });
			return;
		}
		const id = randomUUID();
		const log = openSync(join(owner.dir, "retention.log"), "a", 0o600);
		try {
			const args = compiledExecutable ? [] : [Bun.main];
			const child = Bun.spawn([process.execPath, ...args, workerFlag, id], {
				detached: true,
				cwd: stateRoot(),
				env: {
					BOATHOOK_STATE_DIR: stateRoot(),
					HOME: process.env.HOME,
					PATH: process.env.PATH,
				},
				stdin: "ignore",
				stdout: "ignore",
				stderr: log,
			});
			child.unref();
			await writeRecord(owner.file, { pid: child.pid, id, revision });
		} finally {
			closeSync(log);
		}
	});
}

// A scan only nominates candidates. The supervisor checks the live policy
// and the current profile again inside the same lock as manual removal.
export async function sweepSessions(removeExpired: RemoveExpired) {
	const deleteIfIdleFor = (await readLocalConfig()).session?.deleteIfIdleFor;
	if (!deleteIfIdleFor) return;
	const logger = createLogger();
	let removed = false;
	let next = Infinity;
	const directories = await listDirectories(join(stateRoot(), "sessions"));
	for (const dir of directories) {
		try {
			const record = await readSession(join(dir, "session.json"));
			if (
				!record ||
				sessionPaths(record.name).dir !== dir ||
				record.profileProbe ||
				(await isPendingLoginSession(record.name))
			)
				continue;
			const last = await readLastUsed(join(dir, "usage.json"));
			if (!last) continue;
			const deadline = Date.parse(last) + deleteIfIdleFor;
			if (deadline > Date.now()) {
				next = Math.min(next, deadline);
				continue;
			}
			if (await removeExpired(record.name)) {
				removed = true;
				logger.info("已删除过期会话", { session: record.name });
			} else next = Math.min(next, Date.now() + minute);
		} catch (error) {
			if (
				isCommandError(error) &&
				["SESSION_NOT_FOUND", "LOGIN_IN_PROGRESS"].includes(error.code)
			)
				continue;
			if (!isCommandError(error) || error.code !== "SESSION_BUSY")
				logger.warn("无法核实会话，已跳过清理。", { error: String(error) });
			next = Math.min(next, Date.now() + minute);
		}
	}
	if (removed) await collectUnusedPluginPackages();
	return Number.isFinite(next)
		? Math.max(1000, Math.min(next - Date.now(), minute))
		: undefined;
}

export async function runRetentionWorker(
	id: string,
	removeExpired: RemoveExpired,
) {
	const owner = registry();
	const current = async () => {
		const record = await owner.read();
		return record?.id === id && record.pid === process.pid ? record : undefined;
	};
	// Wait for the parent to publish this child's identity before the first scan.
	let active = await withPathLock(owner.lock, current);
	while (active) {
		ensurePrivateDirectory(stateRoot());
		ensurePrivateDirectory(owner.dir);
		const wait = await sweepSessions(removeExpired);
		if (wait === undefined) {
			const revision = active.revision;
			active = await withPathLock(owner.lock, async () => {
				const latest = await current();
				if (latest?.revision !== revision) return latest;
				await rm(owner.file);
			});
		} else {
			await Bun.sleep(wait);
			active = await current();
		}
	}
}
