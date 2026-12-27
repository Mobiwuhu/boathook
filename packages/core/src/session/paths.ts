import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import { ensurePrivateDirectory } from "../storage/files.ts";
import { stateRoot } from "../storage/paths.ts";
import { parseProfileName } from "./name.ts";

// The first launch computes the address before the runtime directory exists.
function physicalPath(path: string): string {
	try {
		return realpathSync.native(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return join(physicalPath(dirname(path)), basename(path));
	}
}

function sessionSocket(run: string) {
	// Resolve aliases above the state root, but never let a runtime directory
	// redirect both a session's token and its socket to another daemon.
	for (const path of [dirname(run), run]) {
		const entry = lstatSync(path, { throwIfNoEntry: false });
		if (entry && (!entry.isDirectory() || entry.uid !== process.getuid?.()))
			throw new CommandError(
				"SESSION_BUSY",
				t("session.request.temporarilyCouldNotConfirmSessionInstance"),
				3,
			);
	}
	const physicalRun = physicalPath(run);
	const preferredSocket = join(physicalRun, "daemon.sock");
	if (Buffer.byteLength(preferredSocket) <= 100) return preferredSocket;
	const socketId = createHash("sha256")
		.update(physicalRun)
		.digest("hex")
		.slice(0, 24);
	return join("/tmp", `boathook-${process.getuid?.()}`, `${socketId}.sock`);
}

export function sessionPaths(name: string) {
	return sessionPathsById(namedId(name));
}

export function reseedStage(directory: string): string {
	return join(directory, ".reseed");
}

// Offline log export must work even if the runtime directory is damaged.
export function sessionFilesById(id: string) {
	const root = stateRoot();
	const dir = join(root, "sessions", id);
	return {
		root,
		dir,
		logPath: join(dir, "daemon.log"),
		profilePath: join(dir, "profile"),
		artifactsPath: join(dir, "artifacts"),
	};
}

export function sessionPathsById(id: string) {
	const files = sessionFilesById(id);
	const run = join(files.root, "run", id);
	return {
		...files,
		run,
		socketPath: sessionSocket(run),
		tokenPath: join(run, "daemon.token"),
		processPath: join(run, "process.json"),
		// Waiters must keep the same inode when either directory is removed.
		lockPath: join(files.root, "run", "session-locks", id),
	};
}

export type SessionPaths = ReturnType<typeof sessionPaths>;

export function isSessionId(id: string) {
	return /^[a-f0-9]{20}$/.test(id);
}

export function namedId(name: string): string {
	return createHash("sha256")
		.update(parseProfileName(name))
		.digest("hex")
		.slice(0, 20);
}

export function prepareSessionLock(paths: SessionPaths): string {
	for (const directory of [
		paths.root,
		dirname(paths.dir),
		dirname(paths.run),
		dirname(paths.lockPath),
	]) {
		ensurePrivateDirectory(directory);
	}
	return paths.lockPath;
}

export function prepareSessionDirectories(paths: SessionPaths): void {
	prepareSessionLock(paths);
	for (const directory of [
		paths.run,
		paths.dir,
		dirname(paths.socketPath),
		paths.artifactsPath,
	]) {
		ensurePrivateDirectory(directory);
	}
}
