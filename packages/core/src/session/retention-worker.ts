import { randomUUID } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import { realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { t } from "@boathook/i18n";
import { z } from "incur";
import { readLocalConfig } from "../config/session.ts";
import { compiledExecutable } from "../runtime/executables.ts";
import { createLogger } from "../runtime/logger.ts";
import { inspectProcess, signalProcess } from "../runtime/process-identity.ts";
import {
	ensurePrivateDirectory,
	readJson,
	writeRecord,
} from "../storage/files.ts";
import { stateRoot } from "../storage/paths.ts";
import { withPathLock } from "./lock.ts";
import { listDirectories } from "./store.ts";

const registration = z.object({
	pid: z.int().positive(),
	id: z.uuid(),
	revision: z.uuid(),
});
const installation = z.object({ entry: z.string().min(1) });
const workerFlag = "--boathook-retention";

function registry() {
	const dir = join(stateRoot(), "run");
	const file = join(dir, "retention.json");
	const installed = join(dir, "retention-entry.json");
	return {
		dir,
		file,
		installed,
		lock: join(dir, "retention.lock"),
		sweepLock: join(dir, "retention-sweep.lock"),
		read: () => readJson(file, registration),
		installation: () => readJson(installed, installation),
	};
}

function isWorker(record: z.infer<typeof registration>) {
	const identity = inspectProcess(record.pid);
	return identity?.hasArgument(workerFlag) && identity.hasArgument(record.id);
}

// The child waits for the registration lock before reading its identity.
async function launchWorker(
	owner: ReturnType<typeof registry>,
	command: string[],
) {
	const id = randomUUID();
	const log = openSync(join(owner.dir, "retention.log"), "a", 0o600);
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
		await writeRecord(owner.file, {
			pid: child.pid,
			id,
			revision: randomUUID(),
		});
	} finally {
		closeSync(log);
	}
}

async function ownsEntry(owner: ReturnType<typeof registry>) {
	const installed = await owner.installation();
	return (
		!installed ||
		(await realpath(installed.entry)) === (await realpath(process.execPath))
	);
}

// Starts only take the short registration lock. A new revision invalidates
// a pending idle exit even when the scan missed a just-created directory.
export async function scheduleRemoval() {
	try {
		if (!(await readLocalConfig()).session?.deleteIfIdleFor) return;
		const owner = registry();
		await withPathLock(owner.lock, async () => {
			if (!(await ownsEntry(owner))) return;
			const current = await owner.read();
			if (current && isWorker(current)) {
				await writeRecord(owner.file, { ...current, revision: randomUUID() });
				return;
			}
			await launchWorker(
				owner,
				compiledExecutable ? [process.execPath] : [process.execPath, Bun.main],
			);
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
	link: () => Promise<void>,
) {
	const owner = registry();
	ensurePrivateDirectory(stateRoot());
	ensurePrivateDirectory(owner.dir);
	await withPathLock(owner.sweepLock, () =>
		withPathLock(owner.lock, async () => {
			const previous = await owner.read();
			const installed = await owner.installation();
			const sessions = await listDirectories(join(stateRoot(), "sessions"));
			const enabled = await readLocalConfig().then(
				(config) => config.session?.deleteIfIdleFor,
				() => !!previous,
			);
			try {
				await writeRecord(owner.installed, { entry });
				if (enabled && sessions.length) await launchWorker(owner, [binary]);
				else if (previous) await rm(owner.file);
				await link();
			} catch (error) {
				if (installed) await writeRecord(owner.installed, installed);
				else await rm(owner.installed, { force: true });
				if (previous) await writeRecord(owner.file, previous);
				else await rm(owner.file, { force: true });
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
	sweep: () => Promise<number | undefined>,
	pause: (delay: number) => Promise<void> = Bun.sleep,
) {
	const owner = registry();
	const current = async () => {
		const record = await owner.read();
		return record?.id === id && record.pid === process.pid ? record : undefined;
	};
	if (!(await withPathLock(owner.lock, current))) return;
	let warned = false;
	while (true) {
		try {
			ensurePrivateDirectory(stateRoot());
			ensurePrivateDirectory(owner.dir);
			const scanned = await withPathLock(owner.sweepLock, async () => {
				const active = await current();
				if (!active || !(await ownsEntry(owner))) return;
				return { revision: active.revision, wait: await sweep() };
			});
			if (!scanned) return;
			if (scanned.wait === undefined) {
				const done = await withPathLock(owner.lock, async () => {
					const latest = await current();
					if (!latest) return true;
					if (latest.revision !== scanned.revision) return false;
					await rm(owner.file);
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
