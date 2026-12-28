import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveConfig } from "../../packages/core/src/config/session.ts";
import { createSessionWriter } from "../../packages/core/src/daemon/checkpoint.ts";
import { positiveDurationMs } from "../../packages/core/src/runtime/duration.ts";
import { isIdle, readLastUsed } from "../../packages/core/src/session/usage.ts";
import { sessionStore } from "../../packages/core/src/storage/index.ts";

const dirs: string[] = [];
async function session() {
	const root = await mkdtemp(join(tmpdir(), "boathook-clock-"));
	dirs.push(root);
	const dir = join(root, "sessions", "clock");
	const store = sessionStore(dir);
	const record = { name: "clock", config: await resolveConfig({}, dir, {}) };
	function start(now?: () => number) {
		const writer = createSessionWriter(dir, store.read(), now);
		writer.publish(record, { version: 2, tabs: [] });
		return writer.usage;
	}
	return { dir, start, store };
}
afterEach(async () => {
	for (const dir of dirs.splice(0))
		await rm(dir, { recursive: true, force: true });
});

test("overlapping tab operations cannot move the UTC clock backwards across restart", async () => {
	const { dir, start } = await session();
	const first = Date.parse("2026-11-01T01:59:59.999-04:00");
	let now = first;
	const clock = start(() => now);
	const gate = Promise.withResolvers<void>();
	async function slowTab() {
		clock.touch();
		await gate.promise;
		clock.touch();
	}
	const slow = slowTab();
	expect(clock.lastUsedAt).toBe("2026-11-01T05:59:59.999Z");
	expect(readLastUsed(dir)).toBeNull();
	now++;
	clock.touch();
	clock.touch();
	now = first - 100;
	gate.resolve();
	await slow;
	expect(clock.lastUsedAt).toBe("2026-11-01T06:00:00.000Z");
	clock.save();
	expect(readLastUsed(dir)).toBe(clock.lastUsedAt);
	const reopened = start(() => now);
	reopened.touch();
	expect(reopened.lastUsedAt).toBe(clock.lastUsedAt);
	expect(readLastUsed(dir)).toBeNull();
	now = first + 2;
	reopened.touch();
	expect(readLastUsed(dir)).toBeNull();
	now += 60_000;
	reopened.save();
	expect(readLastUsed(dir)).toBe("2026-11-01T06:00:00.001Z");
});

test("a crash or failed shutdown write cannot expose the previous run's timestamp", async () => {
	const { dir, start } = await session();
	const first = start();
	first.touch();
	first.save();
	const next = start();
	expect(readLastUsed(dir)).toBeNull();
	await rm(sessionStore(dir).location);
	next.touch();
	expect(() => next.save()).toThrow();
	expect(readLastUsed(dir)).toBeNull();
});

test("a session cannot start if its previous checkpoint cannot be revoked", async () => {
	const { dir, store, start } = await session();
	const clock = start();
	clock.touch();
	clock.save();
	const stale = store.read();
	const current = start();
	current.touch();
	current.save();
	expect(() => createSessionWriter(dir, stale)).toThrow();
	expect(readLastUsed(dir)).toBe(current.lastUsedAt);
});

test("unknown history is never inferred from file timestamps", async () => {
	const { dir, store, start } = await session();
	expect(readLastUsed(dir)).toBeNull();
	start();
	const saved = store.read();
	if (!saved) throw Error("missing seed");
	for (const value of ["{", "{}", "2026-12-15 00:00:00"]) {
		store.saveUsage(saved.revision, value);
		expect(readLastUsed(dir)).toBeNull();
	}
});

test("the inclusive cutoff excludes active, uncertain, unknown and newer sessions", () => {
	const now = Date.parse("2026-03-12T04:00:00.000-04:00");
	const cutoff = now - positiveDurationMs.parse("7d");
	expect(cutoff).toBe(Date.parse("2026-03-05T03:00:00.000-05:00"));
	expect(cutoff).toBe(now - positiveDurationMs.parse("168h"));
	const session = {
		lastUsedAt: new Date(cutoff).toISOString(),
		state: "running",
	};
	expect(isIdle(session, cutoff)).toBe(true);
	expect(isIdle({ ...session, state: "stopped" }, cutoff)).toBe(true);
	expect(
		isIdle({ ...session, activeCommand: { command: "run-code" } }, cutoff),
	).toBe(false);
	expect(isIdle({ ...session, state: "unknown" }, cutoff)).toBe(false);
	expect(isIdle({ ...session, lastUsedAt: null }, cutoff)).toBe(false);
	expect(isIdle(session, cutoff - 1)).toBe(false);
});
