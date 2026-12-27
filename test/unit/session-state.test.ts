import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveConfig } from "../../packages/core/src/config/session.ts";
import {
	createSessionWriter,
	createTabCheckpoint,
} from "../../packages/core/src/daemon/checkpoint.ts";
import { planNavigation } from "../../packages/core/src/session/navigation.ts";
import { namedId } from "../../packages/core/src/session/paths.ts";
import {
	readSession,
	renameRecordDirectory,
	type SessionRecord,
} from "../../packages/core/src/session/store.ts";
import {
	parseTabSnapshot,
	readActiveTabUrl,
	type TabSnapshot,
} from "../../packages/core/src/session/tab-state.ts";
import { writeRecord } from "../../packages/core/src/storage/files.ts";
import {
	sessionStore,
	storage,
	withStorage,
} from "../../packages/core/src/storage/index.ts";
import { seedSession } from "../support/records.ts";

let directory: string;
let dir: string;
let record: SessionRecord;
const initial: TabSnapshot = {
	version: 2,
	activeTabId: "t-b",
	tabs: [
		{ id: "t-a", name: "chat", url: "https://example.com" },
		{ id: "t-b", name: "plan", url: "https://example.test" },
	],
};
const empty: TabSnapshot = { version: 2, tabs: [] };

beforeEach(async () => {
	directory = mkdtempSync(join(tmpdir(), "boathook-tabs-"));
	dir = join(directory, "sessions", namedId("qa"));
	record = { name: "qa", config: await resolveConfig({}, directory, {}) };
});

afterEach(() => {
	rmSync(directory, { recursive: true, force: true });
});

test("restores the saved tabs and active tab for a session", () => {
	const store = seedSession(dir, record, initial);
	const snapshot = parseTabSnapshot(store.read()?.tabs);
	const plan = planNavigation(snapshot, undefined, false);
	expect(plan.tabs).toEqual(initial.tabs);
	expect(plan.activeTabId).toBe("t-b");
	expect(readActiveTabUrl(dir)).toBe("https://example.test");
	const override = planNavigation(snapshot, "https://example.org", true);
	expect(override.tabs).toEqual([
		{ id: "t-a", name: "chat", url: "https://example.com" },
		{ id: "t-b", name: "plan", url: "https://example.org" },
	]);
	expect(override.activeTabId).toBe("t-b");
});

test("an invalid checkpoint remains intact and cannot be mistaken for a new session", () => {
	const store = seedSession(dir, record, {
		...initial,
		activeTabId: "t-missing",
	});
	const before = store.read();
	expect(() => readActiveTabUrl(dir)).toThrow();
	expect(() => parseTabSnapshot(store.read()?.tabs)).toThrow();
	expect(store.read()).toEqual(before);
	expect(readSession(dir)).toEqual(record);
});

test("keeps an empty session empty on restart unless an entry URL is requested", () => {
	const saved = planNavigation(empty, "https://example.com", false);
	expect(saved.tabs).toEqual([]);
	expect(saved.activeTabId).toBeUndefined();
	const override = planNavigation(empty, "https://example.com", true);
	expect(override.tabs).toMatchObject([
		{ id: override.activeTabId, url: "https://example.com" },
	]);
	const reset = planNavigation(null, "https://example.com", false);
	expect(reset.activeTabId).toMatch(/^t-/);
	expect(reset.tabs).toMatchObject([
		{ id: reset.activeTabId, url: "https://example.com" },
	]);
});

test("a daemon uses only its own successful revisions for tabs, usage and config", () => {
	const store = sessionStore(dir);
	const first = createSessionWriter(dir, null);
	expect(store.read()).toBeNull();
	expect(() => first.checkpoint(initial)).toThrow();
	first.publish(record, initial);
	const published = store.read();
	if (!first.revision) throw Error("missing published revision");
	expect(published).toEqual({
		revision: first.revision,
		record,
		tabs: initial,
		lastUsedAt: null,
	});
	const changed = { ...record, template: "new" };
	first.replace(changed);
	expect(first.revision).not.toEqual(published?.revision);
	first.checkpoint(empty);
	first.usage.touch();
	first.usage.save();
	const previous = store.read();
	expect(previous).toEqual({
		revision: first.revision,
		record: changed,
		tabs: empty,
		lastUsedAt: first.usage.lastUsedAt,
	});
	const second = createSessionWriter(dir, previous);
	if (!second.revision) throw Error("missing claimed revision");
	expect(second.revision).not.toBe(first.revision);
	expect(store.read()).toEqual({
		revision: second.revision,
		lastUsedAt: null,
		tabs: empty,
		record: changed,
	});
	expect(() => first.checkpoint(initial)).toThrow();
	second.publish(changed, initial);
	const current = store.read();
	expect(current?.revision).not.toBe(previous?.revision);
	expect(() => first.usage.save()).toThrow();
	expect(() => first.replace(record)).toThrow();
	expect(() => first.publish(record, empty)).toThrow();
	expect(() => createSessionWriter(dir, previous)).toThrow();
	expect(store.read()).toEqual(current);
	if (!current) throw Error("missing session");
	store.remove(current.revision);
	expect(() => first.publish(record, initial)).toThrow();
	expect(store.read()).toBeNull();
});

test("failed publication leaves the previous record and tabs together with no old expiry", () => {
	const store = seedSession(dir, record, initial);
	const saved = store.read();
	if (!saved) throw Error("missing seed");
	store.saveUsage(saved.revision, "2026-03-04T00:00:00.000Z");
	const writer = withStorage(
		{
			...storage(),
			session: () => ({
				...store,
				publish() {
					throw Error("publication failed");
				},
			}),
		},
		() => createSessionWriter(dir, store.read()),
	);
	expect(() =>
		writer.publish({ ...record, template: "different" }, empty),
	).toThrow("publication failed");
	if (!writer.revision) throw Error("missing claimed revision");
	expect(store.read()).toEqual({
		...saved,
		revision: writer.revision,
		lastUsedAt: null,
	});
});

test("restores the source directory if the rename cannot update its record", async () => {
	const source = join(directory, "source");
	const target = join(directory, "target");
	mkdirSync(source);
	const record = { name: "source" };
	await writeRecord(join(source, "record.json"), record);
	await expect(
		renameRecordDirectory(
			source,
			target,
			() =>
				writeRecord(join(target, "missing", "record.json"), { name: "target" }),
			new Error("Name already in use"),
		),
	).rejects.toMatchObject({ code: "ENOENT" });
	expect(readdirSync(directory)).toEqual(["source"]);
	expect(await Bun.file(join(source, "record.json")).json()).toEqual(record);
});

test("only completed background changes advance the tab checkpoint, stop remains strict", async () => {
	let url = "about:blank";
	let fail = false;
	const failures: unknown[] = [];
	const writes: TabSnapshot[] = [];
	const reasons: ("stop" | undefined)[] = [];
	const snapshot = (): TabSnapshot => ({
		version: 2,
		activeTabId: "t-a",
		tabs: [{ id: "t-a", url }],
	});
	const writer = createTabCheckpoint(
		(current, reason) => {
			if (fail) throw Error("write failed");
			reasons.push(reason);
			writes.push(current);
		},
		snapshot,
		(e) => failures.push(e),
		snapshot(),
	);
	const flush = async () => {
		writer.schedule();
		writer.schedule();
		await Bun.sleep(160);
		await writer.drain();
	};
	await flush();
	expect(writes).toHaveLength(0);
	url = "https://example.org/";
	writer.schedule();
	writer.cancel();
	await Bun.sleep(160);
	expect(writes).toHaveLength(0);
	fail = true;
	await flush();
	expect(failures).toHaveLength(1);
	fail = false;
	await flush();
	expect(writes).toEqual([snapshot()]);
	fail = true;
	await expect(writer.save()).rejects.toThrow("write failed");
	fail = false;
	await writer.save();
	expect(writes).toEqual([snapshot(), snapshot()]);
	expect(reasons).toEqual([undefined, "stop"]);
});
