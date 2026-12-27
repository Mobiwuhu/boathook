import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { basename, dirname } from "node:path";
import type { Storage } from "./contract.ts";

const scope = new AsyncLocalStorage<Storage>();
let installed: Storage | undefined;

// Only the composition root sets a process default. Scoped substitutions
// cannot replace the implementation under a running daemon.
export function installStorage(implementation: Storage) {
	assert(!installed || installed === implementation);
	installed = implementation;
}

export function withStorage<T>(implementation: Storage, run: () => T): T {
	return scope.run(implementation, run);
}

export function storage(): Storage {
	const current = scope.getStore() ?? installed;
	assert(current);
	return current;
}

// The profile layout is local to the host. Adapters are addressed by root and logical key.
export function sessionStore(directory: string) {
	const parent = dirname(directory);
	assert.equal(basename(parent), "sessions");
	return storage().session(dirname(parent), basename(directory));
}
