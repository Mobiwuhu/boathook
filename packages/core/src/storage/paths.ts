import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { ensurePrivateDirectory } from "./files.ts";

export function stateRoot(): string {
	return resolve(
		process.env.BOATHOOK_STATE_DIR ?? join(homedir(), ".boathook"),
	);
}

export function lockDirectory() {
	return ensurePrivateDirectory(
		join(ensurePrivateDirectory(stateRoot()), "locks"),
	);
}
