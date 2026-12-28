import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import type { SessionPaths } from "../../packages/core/src/session/paths.ts";
import type {
	ProcessRecord,
	SessionRecord,
} from "../../packages/core/src/session/store.ts";
import type { TabSnapshot } from "../../packages/core/src/session/tab-state.ts";
import { writeRecord } from "../../packages/core/src/storage/files.ts";
import {
	sessionStore,
	storage,
} from "../../packages/core/src/storage/index.ts";

export function setSettings(root: string, value: object | string) {
	const target = storage().settings(root);
	return target.replace(
		typeof value === "string" ? value : JSON.stringify(value),
		target.read()?.revision ?? 0,
	);
}

export function seedSession(
	dir: string,
	record: SessionRecord,
	tabs: TabSnapshot = { version: 2, tabs: [] },
) {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const store = sessionStore(dir);
	store.publish(store.read()?.revision ?? null, record, tabs);
	return store;
}

export async function seedEndpoint(
	paths: Pick<SessionPaths, "dir" | "ownerPath" | "socketPath">,
	instance: ProcessRecord = {
		id: crypto.randomUUID(),
		pid: process.pid,
		socketPath: paths.socketPath,
	},
	token = randomBytes(32).toString("hex"),
) {
	const store = sessionStore(paths.dir);
	const saved = store.read();
	assert(saved);
	const claim = store.beginStart(saved.revision, instance, token);
	store.publish(
		claim,
		saved.record as SessionRecord,
		saved.tabs as TabSnapshot,
		instance.id,
	);
	await writeRecord(paths.ownerPath, { id: instance.id, pid: instance.pid });
	return token;
}
