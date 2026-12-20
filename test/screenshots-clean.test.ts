import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdtempSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withLanguage } from "@boathook/i18n";
import {
	cleanArtifactFiles,
	SCREENSHOT_ARTIFACT_KIND,
} from "../packages/core/src/artifacts/store.ts";
import { selectBuiltinCommand } from "../packages/core/src/commands/catalog.ts";
import {
	countScreenshots,
	listScreenshots,
} from "../packages/core/src/commands/screenshots.ts";
import { durationMs } from "../packages/core/src/runtime/duration.ts";
import { prepareCli } from "./support/commands.ts";

let directory: string;

function clean(options: { olderThan?: number; dryRun?: boolean } = {}) {
	return cleanArtifactFiles({
		dir: directory,
		kind: SCREENSHOT_ARTIFACT_KIND,
		...options,
	});
}

function createScreenshot(name: string, ageMs = 0): string {
	const filepath = join(directory, name);
	writeFileSync(filepath, "fake-png-data");
	if (ageMs > 0) {
		const past = new Date(Date.now() - ageMs);
		utimesSync(filepath, past, past);
	}
	return filepath;
}

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "boathook-screenshots-"));
});

afterEach(() => {
	rmSync(directory, { recursive: true, force: true });
});

describe("screenshots clean --dry-run", () => {
	test("lists files that would be deleted without removing them", async () => {
		createScreenshot("a.png");
		createScreenshot("b.png");

		const res = clean({ dryRun: true });

		expect(res.ok).toBe(true);
		if (res.ok) {
			expect(res.data).toContain("Would delete 2 screenshot");
		}
		expect(withLanguage("zh-CN", () => clean({ dryRun: true }))).toMatchObject({
			data: expect.stringContaining("将删除 2 个截图"),
		});
		// Files must still exist
		expect(existsSync(join(directory, "a.png"))).toBe(true);
		expect(existsSync(join(directory, "b.png"))).toBe(true);
	});

	test("respects --older-than filter in dry-run mode", async () => {
		createScreenshot("old.png", 2 * 60 * 60 * 1000); // 2 hours old
		createScreenshot("new.png"); // just created

		const res = clean({ olderThan: durationMs.parse("1h"), dryRun: true });

		expect(res.ok).toBe(true);
		if (res.ok) {
			expect(res.data).toContain("Would delete 1 screenshot");
		}
		// Both files must still exist
		expect(existsSync(join(directory, "old.png"))).toBe(true);
		expect(existsSync(join(directory, "new.png"))).toBe(true);
	});

	test("reports zero when no files match in dry-run mode", async () => {
		createScreenshot("new.png"); // just created

		const res = clean({ olderThan: durationMs.parse("1h"), dryRun: true });

		expect(res.ok).toBe(true);
		if (res.ok) {
			expect(res.data).toContain("Would delete 0 screenshot");
		}
	});

	test("shows file names in dry-run output", async () => {
		createScreenshot("shot1.png");

		const res = clean({ dryRun: true });

		expect(res.ok).toBe(true);
		if (res.ok) {
			expect(res.data).toContain("shot1.png");
		}
	});
});

describe("screenshots clean (existing behaviour with dir override)", () => {
	test("deletes files without --dry-run", async () => {
		createScreenshot("a.png");
		createScreenshot("b.png");

		const res = clean();

		expect(res.ok).toBe(true);
		if (res.ok) {
			expect(res.data).toContain("Deleted 2 screenshot");
		}
		expect(existsSync(join(directory, "a.png"))).toBe(false);
		expect(existsSync(join(directory, "b.png"))).toBe(false);
	});

	test("deletes only old files with --older-than", async () => {
		createScreenshot("old.png", 2 * 60 * 60 * 1000);
		createScreenshot("new.png");

		const res = clean({ olderThan: durationMs.parse("1h") });

		expect(res.ok).toBe(true);
		if (res.ok) {
			expect(res.data).toContain("Deleted 1 screenshot");
		}
		expect(existsSync(join(directory, "old.png"))).toBe(false);
		expect(existsSync(join(directory, "new.png"))).toBe(true);
	});
});

test("a positional duration, typo or duplicate filter never widens deletion", async () => {
	const path = createScreenshot("keep.png", durationMs.parse("7d"));
	for (const args of [
		["7d"],
		["--older-than"],
		["--older-then", "7d"],
		["--older-than", "1h", "--older-than", "7d"],
		["--dry-run", "3h"],
		["--older-than", "garbage"],
		["--older-than", "7"],
		["--older-than", "1.5d"],
		["--older-than", "1s"],
		["--older-than", "999999999999d"],
	]) {
		for (const group of ["screenshot", "trace", "video"]) {
			const selection = selectBuiltinCommand(group, ["clean", ...args]);
			if (!selection?.definition) throw new Error("Missing cleanup command");
			expect(
				prepareCli(selection.definition, `${group} clean`, selection.args),
			).toMatchObject({ ok: false, code: "INVALID_ARGUMENTS" });
		}
		expect(existsSync(path)).toBe(true);
	}
});

test("screenshot list and count have consistent JSON inventory and byte totals", () => {
	createScreenshot("one.png");
	createScreenshot("ignored.txt");
	expect(listScreenshots(true, directory)).toMatchObject({
		ok: true,
		data: [{ name: "one.png", sizeBytes: 13 }],
	});
	expect(countScreenshots(true, directory)).toMatchObject({
		ok: true,
		data: { count: 1, sizeBytes: 13 },
	});
});
