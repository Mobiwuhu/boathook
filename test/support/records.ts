import type { SessionRecord } from "../../packages/core/src/session/store.ts";
import type { TabSnapshot } from "../../packages/core/src/session/tab-state.ts";
import { storage } from "../../packages/core/src/storage/index.ts";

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
	const store = storage().session(dir);
	store.publish(store.read()?.revision ?? null, record, tabs);
	return store;
}
