import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createReplay } from "../../packages/core/src/commands/replay.ts";
import { handleReport } from "../../packages/core/src/commands/report.ts";

test("report and replay use the screenshot inventory and never synthesize commands", async () => {
	const dir = await mkdtemp(join(tmpdir(), "bh-views-"));
	const original = process.env.BOATHOOK_ARTIFACT_DIR;
	process.env.BOATHOOK_ARTIFACT_DIR = dir;
	try {
		const out = join(dir, "report.html");
		const title = "<em>Fixture</em>";
		await Bun.write(out, "existing");
		expect((await handleReport({ out })).ok).toBe(false);
		expect(await Bun.file(out).text()).toBe("existing");
		expect((await createReplay()).ok).toBe(false);
		const files = join(dir, "screenshots");
		await mkdir(files);
		const names = ["z<img>.jpeg", "second.webp", "a.png", "hidden.txt"];
		for (const [i, name] of names.entries()) {
			const path = join(files, name);
			await Bun.write(path, name);
			await utimes(path, 100 + i, 100 + i);
		}
		expect((await handleReport({ out, title })).ok).toBe(true);
		const report = await Bun.file(out).text();
		const results = await Promise.all([
			createReplay(title),
			createReplay(title),
		]);
		expect(results.every((result) => result.ok)).toBe(true);
		const timelines = join(dir, "replays");
		const entries = await readdir(timelines);
		expect(entries).toHaveLength(2);
		const html = await Bun.file(
			join(timelines, entries[0] ?? "missing"),
		).text();
		for (const page of [html, report]) {
			expect(page).toContain("&lt;em&gt;Fixture&lt;/em&gt;");
			expect(page).not.toContain("<img>");
			expect(page).not.toContain("hidden.txt");
			for (const mime of ["image/png", "image/jpeg", "image/webp"])
				expect(page).toContain(`data:${mime};base64,`);
		}
		expect(report.indexOf("a.png")).toBeLessThan(
			report.indexOf("z&lt;img&gt;.jpeg"),
		);
		const items = JSON.parse(
			html.match(/const entries = (.*);/)?.[1] ?? "null",
		);
		expect(items.map((item: { name: string }) => item.name)).toEqual(
			names.slice(0, 3),
		);
		expect(Object.keys(items[0]).sort()).toEqual(["base64", "mtime", "name"]);
		expect(items[0].mtime).toBe("1970-01-01T00:01:40.000Z");
	} finally {
		if (original === undefined) delete process.env.BOATHOOK_ARTIFACT_DIR;
		else process.env.BOATHOOK_ARTIFACT_DIR = original;
		await rm(dir, { recursive: true, force: true });
	}
});
