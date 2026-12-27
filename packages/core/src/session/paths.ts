import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { ensurePrivateDirectory } from "../storage/files.ts";
import { stateRoot } from "../storage/paths.ts";
import { parseProfileName } from "./name.ts";

// A first start computes the socket address before the session directory exists.
function physicalPath(path: string): string {
	try {
		return realpathSync.native(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return join(physicalPath(dirname(path)), basename(path));
	}
}

function sessionRuntimePaths(dir: string) {
	const physicalDir = physicalPath(dir);
	const preferredSocket = join(physicalDir, "daemon.sock");
	const socketId = createHash("sha256")
		.update(physicalDir)
		.digest("hex")
		.slice(0, 24);
	const socketPath =
		Buffer.byteLength(preferredSocket) <= 100
			? preferredSocket
			: join("/tmp", `boathook-${process.getuid?.()}`, `${socketId}.sock`);
	return {
		socketPath,
		tokenPath: join(dir, "daemon.token"),
		processPath: join(dir, "process.json"),
	};
}

export function sessionPaths(name: string) {
	return sessionPathsById(namedId(name));
}

export function reseedStage(directory: string): string {
	return join(directory, ".reseed");
}

export function sessionPathsById(id: string) {
	const root = stateRoot();
	const dir = join(root, "sessions", id);
	return {
		root,
		dir,
		...sessionRuntimePaths(dir),
		// A lock must outlive deletion or renaming of the profile directory.
		lockPath: join(root, "run", "session-locks", id),
		logPath: join(dir, "daemon.log"),
		profilePath: join(dir, "profile"),
		artifactsPath: join(dir, "artifacts"),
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
		join(paths.root, "run"),
		dirname(paths.lockPath),
	]) {
		ensurePrivateDirectory(directory);
	}
	return paths.lockPath;
}

export function prepareSessionDirectories(paths: SessionPaths): void {
	prepareSessionLock(paths);
	for (const directory of [
		paths.dir,
		dirname(paths.socketPath),
		paths.artifactsPath,
	]) {
		ensurePrivateDirectory(directory);
	}
}
