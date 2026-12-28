import { join } from "node:path";
import { t } from "@boathook/i18n";
import { readIdleDeletionMs } from "../../packages/core/src/config/local.ts";
import { signalProcess } from "../../packages/core/src/runtime/process-identity.ts";
import { withTimeout } from "../../packages/core/src/runtime/timeout.ts";
import { withPathLock } from "../../packages/core/src/session/lock.ts";
import {
	isWorker,
	launchWorker,
	retentionRegistry,
} from "../../packages/core/src/session/retention-worker.ts";
import { listDirectories } from "../../packages/core/src/session/store.ts";
import type { CleanupState } from "../../packages/core/src/storage/contract.ts";
import { stateRoot } from "../../packages/core/src/storage/paths.ts";

const readyTimeoutMs = 5_000;
type Registry = ReturnType<typeof retentionRegistry>;

// Start with the input pipe open. Do not spend the worker's lock timeout
// waiting for a potentially slow backup, migration or entry switch.
function prepare(owner: Registry, binary: string) {
	const ready = Promise.withResolvers<string>();
	const { child, worker } = launchWorker(owner, [binary], ready.resolve);
	return {
		worker,
		release: () => child.stdin?.end(),
		async confirmed() {
			const result = await withTimeout(
				() => Promise.race([ready.promise, child.exited]),
				readyTimeoutMs,
			).catch(() => undefined);
			if (child.exitCode === null && child.signalCode === null)
				child.disconnect();
			return result === worker.id;
		},
	};
}

// The first registration can be staged on a database copy. Only the live
// registry may be used for a replacement after the commit.
export async function activateRetention(
	entry: string,
	binary: string,
	link: (cleanup: CleanupState) => Promise<void>,
	committed?: Registry,
) {
	const owner = retentionRegistry();
	const live = committed ?? owner;
	await withPathLock(owner.sweepLock, async () => {
		const first = await withPathLock(owner.lock, async () => {
			const installed = owner.read();
			const previous = installed.worker;
			const enabled = await readIdleDeletionMs().catch(() => !!previous);
			const pending =
				enabled && (await listDirectories(join(stateRoot(), "sessions"))).length
					? prepare(owner, binary)
					: undefined;
			const next = { entry, worker: pending?.worker };
			try {
				owner.save(next);
				await link(next);
			} catch (error) {
				owner.save(installed);
				throw error;
			} finally {
				pending?.release();
			}
			try {
				if (previous && isWorker(previous))
					signalProcess(previous.pid, "SIGTERM");
			} catch {
				console.warn(
					t("session.retentionWorker.oldCleanupProcessWillExitNext"),
				);
			}
			return pending;
		});
		// A committed installation must never roll back on a cleanup failure.
		if (!first) return;
		try {
			if (await first.confirmed()) return;
			const retry = await withPathLock(live.lock, async () => {
				const current = live.read();
				if (current.entry !== entry || current.worker?.id !== first.worker.id)
					return;
				const replacement = prepare(live, binary);
				try {
					live.save({ entry, worker: replacement.worker });
					return replacement;
				} finally {
					replacement.release();
				}
			});
			if (!retry || (await retry.confirmed())) return;
		} catch {
			/* report below without changing the committed result */
		}
		console.warn(t("release.installUpgrade.cleanupFailed", { log: live.log }));
	});
}
