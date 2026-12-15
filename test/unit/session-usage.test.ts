import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { countsAsUse } from "../../packages/core/src/commands/catalog.ts";
import {
	createUsageClock,
	isIdle,
	readLastUsed,
} from "../../packages/core/src/session/usage.ts";

const dirs: string[] = [];
async function usageFile() {
	const dir = await mkdtemp(join(tmpdir(), "boathook-clock-"));
	dirs.push(dir);
	return join(dir, "usage.json");
}
afterEach(async () => {
	for (const dir of dirs.splice(0))
		await rm(dir, { recursive: true, force: true });
});

test("overlapping tab operations cannot move the UTC clock backwards across restart", async () => {
	const path = await usageFile();
	const first = Date.parse("2026-11-01T01:59:59.999-04:00");
	let now = first;
	const clock = await createUsageClock(path, () => now);
	const gate = Promise.withResolvers<void>();
	async function slowTab() {
		clock.touch();
		await gate.promise;
		clock.touch();
	}
	const slow = slowTab();
	expect(await readLastUsed(path)).toBe("2026-11-01T05:59:59.999Z");
	now++;
	clock.touch();
	clock.touch();
	now = first - 100;
	gate.resolve();
	await slow;
	expect(clock.lastUsedAt).toBe("2026-11-01T06:00:00.000Z");
	const reopened = await createUsageClock(path, () => now);
	reopened.touch();
	expect(await readLastUsed(path)).toBe(clock.lastUsedAt);
	now = first + 2;
	reopened.touch();
	expect(await readLastUsed(path)).toBe("2026-11-01T06:00:00.001Z");
});

test("unknown history is never inferred from file timestamps", async () => {
	const path = await usageFile();
	expect(await readLastUsed(path)).toBeNull();
	for (const value of [
		"{",
		"{}",
		JSON.stringify({ lastUsedAt: "2026-12-15 00:00:00" }),
	]) {
		await Bun.write(path, value);
		expect(await readLastUsed(path)).toBeNull();
	}
});

test("the inclusive cutoff excludes active, uncertain, unknown and newer sessions", () => {
	const now = Date.parse("2026-03-12T08:00:00.000Z");
	const cutoff = now - 7 * 86400000;
	const session = {
		lastUsedAt: new Date(cutoff).toISOString(),
		state: "running",
	};
	expect(isIdle(session, cutoff)).toBe(true);
	expect(isIdle({ ...session, state: "stopped" }, cutoff)).toBe(true);
	expect(
		isIdle({ ...session, activeCommand: { command: "run" } }, cutoff),
	).toBe(false);
	expect(isIdle({ ...session, state: "unknown" }, cutoff)).toBe(false);
	expect(isIdle({ ...session, lastUsedAt: null }, cutoff)).toBe(false);
	expect(isIdle(session, cutoff - 1)).toBe(false);
});

test("only declared inventory actions are passive", () => {
	for (const command of [
		"tab",
		"flow",
		"trace",
		"video",
		"screenshot",
		"frame",
		"intercept",
		"replay",
		"devices",
		"vrt",
	])
		expect(countsAsUse(command, ["list"])).toBe(false);
	expect(countsAsUse("video", ["status"])).toBe(false);
	expect(countsAsUse("screenshot", ["count"])).toBe(false);
	expect(countsAsUse("flow", ["run", "list"])).toBe(true);
	expect(countsAsUse("press", ["list"])).toBe(true);
	expect(countsAsUse("tab", ["switch"])).toBe(true);
});
