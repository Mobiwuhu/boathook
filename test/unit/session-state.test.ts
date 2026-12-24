import { afterEach, beforeEach, expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTabCheckpoint } from "../../packages/core/src/daemon/checkpoint.ts";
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
	expect(readTabSnapshot(stateFile)).toBeNull();
	expect(readdirSync(directory)).toEqual(["tabs.json"]);
	const plan = planNavigation(stateFile, "https://example.com", false);
	expect(
		readdirSync(directory).some((name) =>
			name.startsWith("tabs.json.corrupt-"),
		),
	).toBe(true);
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

test("only completed background changes advance the tab checkpoint, stop remains strict", async () => {
	let url = "about:blank";
	const failures: unknown[] = [];
	const writer = createTabCheckpoint(
		stateFile,
		() => ({ version: 2, activeTabId: "t-a", tabs: [{ id: "t-a", url }] }),
		(e) => failures.push(e),
	);
	const flush = async () => {
		writer.schedule();
		await Bun.sleep(160);
		await writer.drain();
	};
	await writer.save();
	const inode = statSync(stateFile).ino;
	await flush();
	expect(statSync(stateFile).ino).toBe(inode);
	url = "https://example.org/";
	writer.schedule();
	writer.cancel();
	await Bun.sleep(160);
	expect(readTabSnapshot(stateFile)?.tabs[0]?.url).toBe("about:blank");
	rmSync(stateFile);
	mkdirSync(stateFile);
	await flush();
	expect(failures).toHaveLength(1);
	rmSync(stateFile, { recursive: true });
	await flush();
	expect(readTabSnapshot(stateFile)?.tabs[0]?.url).toBe(url);
	rmSync(stateFile);
	mkdirSync(stateFile);
	await expect(writer.save()).rejects.toThrow();
});
