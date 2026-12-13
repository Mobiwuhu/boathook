import { afterEach, beforeEach, expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planNavigation } from "../../packages/core/src/session/navigation.ts";
import { renameRecordDirectory } from "../../packages/core/src/session/store.ts";
import { readTabSnapshot } from "../../packages/core/src/session/tab-state.ts";
import { writeRecord } from "../../packages/core/src/storage/files.ts";

let directory: string;
let stateFile: string;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "boathook-tabs-"));
	stateFile = join(directory, "tabs.json");
});

afterEach(() => {
	rmSync(directory, { recursive: true, force: true });
});

test("restores the saved tabs and active tab for a session", async () => {
	const tabs = [
		{ id: "t-a", name: "chat", url: "https://example.com" },
		{ id: "t-b", name: "plan", url: "https://example.test" },
	];
	await writeRecord(stateFile, { version: 2, tabs, activeTabId: "t-b" });
	const plan = planNavigation(stateFile, undefined, false);
	expect(plan.tabs).toEqual(tabs);
	expect(plan.activeTabId).toBe("t-b");
	const override = planNavigation(stateFile, "https://example.org", true);
	expect(override.tabs).toEqual([
		tabs[0],
		{ ...tabs[1], url: "https://example.org" },
	]);
	expect(override.activeTabId).toBe("t-b");
});

test("backs up corrupt tab state before using the session entry URL", () => {
	writeFileSync(stateFile, "{invalid");
	expect(readTabSnapshot(stateFile)).toBeNull();
	expect(
		readdirSync(directory).some((name) =>
			name.startsWith("tabs.json.corrupt-"),
		),
	).toBe(true);
	const plan = planNavigation(stateFile, "https://example.com", false);
	expect(plan.activeTabId).toMatch(/^t-/);
	expect(plan.tabs).toEqual([
		{ id: plan.activeTabId, url: "https://example.com" },
	]);
});

test("keeps an empty session empty on restart unless an entry URL is requested", async () => {
	await writeRecord(stateFile, { version: 2, tabs: [] });
	const saved = planNavigation(stateFile, "https://example.com", false);
	expect(saved.tabs).toEqual([]);
	expect(saved.activeTabId).toBeUndefined();
	const override = planNavigation(stateFile, "https://example.com", true);
	expect(override.tabs).toEqual([
		{ id: override.activeTabId, url: "https://example.com" },
	]);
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
			join(target, "missing", "record.json"),
			{ name: "target" },
			new Error("Name already in use"),
		),
	).rejects.toMatchObject({ code: "ENOENT" });
	expect(readdirSync(directory)).toEqual(["source"]);
	expect(await Bun.file(join(source, "record.json")).json()).toEqual(record);
});
