import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import { check, lock } from "proper-lockfile";

const lockRetryIntervalMs = 250;

export function isPathLocked(lockPath: string) {
	return check(lockPath, { realpath: false, lockfilePath: lockPath });
}

export async function withPathLock<T>(
	lockPath: string,
	run: () => Promise<T>,
	waitMs = 15_000,
): Promise<T> {
	// The lock path stays stable even if the protected directory moves.
	const release = await lock(lockPath, {
		realpath: false,
		lockfilePath: lockPath,
		retries: {
			retries: Math.ceil(waitMs / lockRetryIntervalMs),
			minTimeout: lockRetryIntervalMs,
			maxTimeout: lockRetryIntervalMs,
		},
	}).catch((error: unknown) => {
		if ((error as NodeJS.ErrnoException).code === "ELOCKED") {
			throw new CommandError(
				"SESSION_BUSY",
				t("session.lock.anotherCommandUpdatingPleaseTryAgain"),
				3,
			);
		}
		throw error;
	});
	try {
		return await run();
	} finally {
		await release();
	}
}

export function withOrderedLocks<T>(
	source: string,
	target: string,
	run: () => Promise<T>,
): Promise<T> {
	// Renames that share a name must acquire its lock in the same order.
	const [first, second] = source < target ? [source, target] : [target, source];
	return withPathLock(first, () =>
		first === second ? run() : withPathLock(second, run),
	);
}
