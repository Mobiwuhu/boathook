import { dlopen, type Pointer, read } from "bun:ffi";
import { constants } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { constants as os } from "node:os";
import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";

const lockRetryIntervalMs = 250;
const darwin = process.platform === "darwin";
const errnoSymbol = darwin ? "__error" : "__errno_location";
const { symbols } = dlopen(
	darwin ? "/usr/lib/libSystem.B.dylib" : "libc.so.6",
	{
		flock: { args: ["i32", "i32"], returns: "i32" },
		[errnoSymbol]: { args: [], returns: "ptr" },
	},
);
const errnoLocation = symbols[errnoSymbol] as () => Pointer;
const lockExclusive = 2;
const lockNonBlocking = 4;

function tryLock(file: FileHandle): boolean {
	while (symbols.flock(file.fd, lockExclusive | lockNonBlocking) !== 0) {
		const errno = read.i32(errnoLocation());
		if (errno === os.errno.EWOULDBLOCK) return false;
		if (errno !== os.errno.EINTR)
			throw new CommandError(
				"LOCK_FAILED",
				t("session.lock.couldNotAcquireFileLock", { errno }),
			);
	}
	return true;
}

export async function isPathLocked(lockPath: string): Promise<boolean> {
	let file: FileHandle | undefined;
	try {
		file = await open(lockPath, constants.O_RDWR | constants.O_NOFOLLOW);
		return !tryLock(file);
	} catch (error) {
		const { code } = error as NodeJS.ErrnoException;
		if (code === "ENOENT") return false;
		if (code === "EISDIR") return true;
		throw error;
	} finally {
		await file?.close();
	}
}

export async function withPathLock<T>(
	lockPath: string,
	run: () => Promise<T>,
	waitMs = 15_000,
): Promise<T> {
	const deadline = performance.now() + waitMs;
	let file: FileHandle | undefined;
	try {
		while (true) {
			file ??= await open(
				lockPath,
				constants.O_RDWR | constants.O_NOFOLLOW | constants.O_CREAT,
				0o600,
			).catch((error: NodeJS.ErrnoException) => {
				if (error.code !== "EISDIR") throw error;
				return undefined;
			});
			if (file && tryLock(file)) return await run();
			const left = deadline - performance.now();
			if (left <= 0)
				throw new CommandError(
					"SESSION_BUSY",
					t("session.lock.anotherCommandUpdatingPleaseTryAgain"),
					3,
				);
			await Bun.sleep(Math.min(left, lockRetryIntervalMs));
		}
	} finally {
		// Never unlink the file. Waiting processes must keep locking the same inode.
		await file?.close();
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
