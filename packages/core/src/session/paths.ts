import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import { ensurePrivateDirectory } from "../storage/files.ts";
import { stateRoot } from "../storage/paths.ts";
import { parseProfileName } from "./name.ts";

// The first launch computes the address before the session directory exists.
function physicalPath(path: string): string {
	try {
		return realpathSync.native(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return join(physicalPath(dirname(path)), basename(path));
	}
}

function sessionSocket(dir: string) {
	// Resolve aliases above the state root, but never let a linked session directory
	// redirect the socket to another daemon.
	for (const path of [dirname(dir), dir]) {
		const entry = lstatSync(path, { throwIfNoEntry: false });
		if (entry && (!entry.isDirectory() || entry.uid !== process.getuid?.()))
			throw new CommandError(
				"SESSION_BUSY",
				t("session.request.temporarilyCouldNotConfirmSessionInstance"),
				3,
			);
	}
	const physicalDir = physicalPath(dir);
	const preferredSocket = join(physicalDir, "daemon.sock");
	if (Buffer.byteLength(preferredSocket) <= 100) return preferredSocket;
	const socketId = createHash("sha256")
		.update(physicalDir)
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

export function daemonInstancePath(directory: string): string {
	return join(directory, "daemon-instance.json");
}

// Offline log export must work even if IPC is unavailable.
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
	return {
		...files,
		socketPath: sessionSocket(files.dir),
		ownerPath: daemonInstancePath(files.dir),
		// Waiters must keep the same inode across rename and removal.
		lockPath: join(files.root, "locks", `session-${id}.lock`),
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
		dirname(paths.lockPath),
	]) {
		ensurePrivateDirectory(directory);
	}
	return paths.lockPath;
}

export function prepareSessionDirectories(paths: SessionPaths): void {
	prepareSessionLock(paths);
	for (const directory of [paths.dir, dirname(paths.socketPath)]) {
		ensurePrivateDirectory(directory);
	}
	// Preserve the link and ownership checks without creating an empty folder.
	if (lstatSync(paths.artifactsPath, { throwIfNoEntry: false }))
		ensurePrivateDirectory(paths.artifactsPath);
}
