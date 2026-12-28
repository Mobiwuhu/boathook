import { randomUUID } from "node:crypto";
import { closeSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { t } from "@boathook/i18n";
import { z } from "zod";
import { readIdleDeletionMs } from "../config/local.ts";
import { compiledExecutable } from "../runtime/executables.ts";
import { createLogger } from "../runtime/logger.ts";
import { inspectProcess, signalProcess } from "../runtime/process-identity.ts";
import type { CleanupState } from "../storage/contract.ts";
import { ensurePrivateDirectory } from "../storage/files.ts";
import { storage } from "../storage/index.ts";
import { lockDirectory, stateRoot } from "../storage/paths.ts";
import { withPathLock } from "./lock.ts";
import { openProcessLog } from "./log.ts";
import { listDirectories } from "./store.ts";

const registration = z.object({
	pid: z.int().positive(),
	id: z.uuid(),
	revision: z.uuid(),
});
const cleanupSchema = z.object({
	entry: z.string().min(1).optional(),
	worker: registration.optional(),
});
const workerFlag = "--boathook-retention";

function registry() {
	const dir = join(stateRoot(), "cache");
	const locks = lockDirectory();
	const settings = storage().settings(stateRoot());
	const read = () => cleanupSchema.parse(settings.readCleanup() ?? {});
	return {
		dir,
		log: join(dir, "retention.log"),
		lock: join(locks, "retention.lock"),
		sweepLock: join(locks, "retention-sweep.lock"),
		read,
		save: settings.saveCleanup,
	};
}

function isWorker(record: z.infer<typeof registration>) {
	const identity = inspectProcess(record.pid);
	return identity?.hasArgument(workerFlag) && identity.hasArgument(record.id);
}

// The child waits for the registration lock before reading its identity.
function launchWorker(owner: ReturnType<typeof registry>, command: string[]) {
	const id = randomUUID();
	ensurePrivateDirectory(owner.dir);
	const log = openProcessLog(owner.log);
	try {
		const child = Bun.spawn([...command, workerFlag, id], {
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
		return {
			pid: child.pid,
			id,
			revision: randomUUID(),
		};
	} finally {
		closeSync(log);
	}
}

async function ownsEntry(entry?: string) {
	return (
		!entry || (await realpath(entry)) === (await realpath(process.execPath))
	);
}

// Starts only take the short registration lock. A new revision invalidates
// a pending idle exit even when the scan missed a just-created directory.
export async function scheduleRemoval() {
	try {
		if (!(await readIdleDeletionMs())) return;
		const owner = registry();
		await withPathLock(owner.lock, async () => {
			const { entry, worker } = owner.read();
			if (!(await ownsEntry(entry))) return;
			owner.save({
				entry,
				worker:
					worker && isWorker(worker)
						? { ...worker, revision: randomUUID() }
						: launchWorker(
								owner,
								compiledExecutable
									? [process.execPath]
									: [process.execPath, Bun.main],
							),
			});
		});
	} catch (error) {
		createLogger().warn(
			t("session.retentionWorker.failedStartIdleSessionCleanup"),
			{ error: String(error) },
		);
	}
}

// Drain before switching. The old worker cannot start another scan, and the
// replacement cannot see its registration until the entry switch commits.
export async function activateRetention(
	entry: string,
	binary: string,
	link: (cleanup: CleanupState) => Promise<void>,
) {
	const owner = registry();

	await withPathLock(owner.sweepLock, () =>
		withPathLock(owner.lock, async () => {
			const installed = owner.read();
			const previous = installed.worker;
			const sessions = await listDirectories(join(stateRoot(), "sessions"));
			const enabled = await readIdleDeletionMs().catch(() => !!previous);
			const next = {
				entry,
				worker:
					enabled && sessions.length
						? launchWorker(owner, [binary])
						: undefined,
			};
			owner.save(next);
			try {
				await link(next);
			} catch (error) {
				owner.save(installed);
				throw error;
			}
			// Its registration is revoked. Wake only an identified, idle worker.
			try {
				if (previous && isWorker(previous))
					signalProcess(previous.pid, "SIGTERM");
			} catch (error) {
				// Activation is committed. A sleeping worker will see the revoked ID on wake.
				createLogger().warn(
					t("session.retentionWorker.oldCleanupProcessWillExitNext"),
					{
						error: String(error),
					},
				);
			}
		}),
	);
}

export async function runRetentionWorker(
	id: string,
	sweep: (log: string) => Promise<number | undefined>,
	pause: (delay: number) => Promise<void> = Bun.sleep,
) {
	const owner = registry();
	const current = async () => {
		const { entry, worker } = owner.read();
		return worker?.id === id && worker.pid === process.pid
			? { entry, ...worker }
			: undefined;
	};
	if (!(await withPathLock(owner.lock, current))) return;
	let warned = false;
	while (true) {
		try {
			ensurePrivateDirectory(stateRoot());
			ensurePrivateDirectory(owner.dir);
			const scanned = await withPathLock(owner.sweepLock, async () => {
				const active = await current();
				if (!active || !(await ownsEntry(active.entry))) return;
				return { revision: active.revision, wait: await sweep(owner.log) };
			});
			if (!scanned) return;
			if (scanned.wait === undefined) {
				const done = await withPathLock(owner.lock, async () => {
					const latest = await current();
					if (!latest) return true;
					if (latest.revision !== scanned.revision) return false;
					owner.save({ entry: latest.entry });
					return true;
				});
				if (done) return;
			} else await pause(scanned.wait);
			warned = false;
		} catch (error) {
			if (!warned)
				createLogger().warn(
					t("session.retentionWorker.pauseIdleSessionCleanupWillRetry"),
					{
						error: String(error),
					},
				);
			warned = true;
			await pause(60_000);
		}
	}
}
