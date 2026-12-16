import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright";
import { encodePng } from "../packages/core/src/artifacts/visual-diff.ts";
import { selectBuiltinCommand } from "../packages/core/src/commands/catalog.ts";
import {
	vrtBaseline,
	vrtCheck,
	vrtInit,
	vrtList,
	vrtUpdate,
} from "../packages/core/src/commands/vrt.ts";
import { prepareCli } from "./support/commands.ts";

const TEST_VRT_DIR = ".boathook/vrt";

function screenshotPage(red = 0) {
	const png = Buffer.from(encodePng(1, 1, Uint8Array.of(red, 0, 0, 255)));
	const screenshot = mock(async ({ path }: { path: string }) => {
		writeFileSync(path, png);
		return png;
	});
	const page = {
		goto: mock(async () => ({ ok: () => true })),
		setViewportSize: mock(async () => {}),
		screenshot,
	};
	return { page: page as unknown as Page, screenshot };
}

function prepare(...args: string[]) {
	const selected = selectBuiltinCommand("vrt", args);
	if (!selected?.definition) return selected?.failure;
	return prepareCli(
		selected.definition,
		["vrt", ...selected.prefix].join(" "),
		selected.args,
	);
}

describe("vrt", () => {
	let originalDirectory: string;
	let projectDirectory: string;
	beforeEach(() => {
		originalDirectory = process.cwd();
		projectDirectory = mkdtempSync(join(tmpdir(), "boathook-vrt-"));
		process.chdir(projectDirectory);
	});

	afterEach(() => {
		process.chdir(originalDirectory);
		rmSync(projectDirectory, { recursive: true, force: true });
	});

	test("requires a known subcommand", () => {
		expect(prepare()).toMatchObject({
			ok: false,
			error: expect.stringContaining("Usage: boathook --session NAME vrt"),
		});
		expect(prepare("unknown")).toMatchObject({
			ok: false,
			error: expect.stringContaining("Unknown vrt subcommand"),
		});
	});

	test("validates leaf options before admission", () => {
		for (const args of [
			["init", "extra"],
			["baseline", "--url", "not-a-url"],
			["check", "--threshold", "1junk"],
			["check", "--threshold", "101"],
			["update"],
			["update", "--all", "--only", "page-mobile"],
			["list", "--threshold", "1"],
		])
			expect(prepare(...args)).toMatchObject({
				ok: false,
				code: "INVALID_ARGUMENTS",
			});
	});

	describe("init", () => {
		test("creates directory structure and config", async () => {
			const result = vrtInit();
			expect(result.ok).toBe(true);
			expect(result.ok && result.data).toContain("VRT initialized");

			expect(existsSync(join(TEST_VRT_DIR, "baselines"))).toBe(true);
			expect(existsSync(join(TEST_VRT_DIR, "current"))).toBe(true);
			expect(existsSync(join(TEST_VRT_DIR, "diffs"))).toBe(true);
			expect(existsSync(join(TEST_VRT_DIR, "config.json"))).toBe(true);
		});

		test("config contains default values", async () => {
			vrtInit();
			const config = JSON.parse(
				readFileSync(join(TEST_VRT_DIR, "config.json"), "utf-8"),
			);
			expect(config.threshold).toBe(5);
			expect(config.viewports).toHaveLength(2);
			expect(config.viewports[0].name).toBe("mobile");
			expect(config.viewports[1].name).toBe("desktop");
			expect(config.pages).toEqual([]);
		});

		test("does not overwrite existing config", async () => {
			mkdirSync(TEST_VRT_DIR, { recursive: true });
			const customConfig = { threshold: 10, viewports: [], pages: [] };
			writeFileSync(
				join(TEST_VRT_DIR, "config.json"),
				JSON.stringify(customConfig),
			);

			vrtInit();

			const config = JSON.parse(
				readFileSync(join(TEST_VRT_DIR, "config.json"), "utf-8"),
			);
			expect(config.threshold).toBe(10);
		});
	});

	describe("list", () => {
		test("returns message when no baselines dir", async () => {
			const result = vrtList(false);
			expect(result.ok).toBe(true);
			expect(result.ok && result.data).toContain(
				"No baselines directory found",
			);
		});

		test("returns message when baselines dir is empty", async () => {
			mkdirSync(join(TEST_VRT_DIR, "baselines"), { recursive: true });
			const result = vrtList(false);
			expect(result.ok).toBe(true);
			expect(result.ok && result.data).toContain(
				"No baseline screenshots found",
			);
		});

		test("lists baseline files with sizes", async () => {
			const baselinesDir = join(TEST_VRT_DIR, "baselines");
			mkdirSync(baselinesDir, { recursive: true });
			// Write a small fake PNG file
			writeFileSync(join(baselinesDir, "home-desktop.png"), Buffer.alloc(1024));
			writeFileSync(join(baselinesDir, "home-mobile.png"), Buffer.alloc(2048));

			const result = vrtList(false);
			expect(result.ok).toBe(true);
			const data = (result.ok && result.data) as string;
			expect(data).toContain("2 baseline(s)");
			expect(data).toContain("home-desktop.png");
			expect(data).toContain("home-mobile.png");
			expect(data).toContain("KB");
		});
	});

	describe("update", () => {
		test("returns error when no current dir", async () => {
			const result = vrtUpdate({ all: true });
			expect(result.ok).toBe(false);
			expect(!result.ok && result.error).toContain(
				"No current screenshots found",
			);
		});

		test("--all only updates known baselines", async () => {
			const currentDir = join(TEST_VRT_DIR, "current");
			const baselinesDir = join(TEST_VRT_DIR, "baselines");
			mkdirSync(currentDir, { recursive: true });
			mkdirSync(baselinesDir, { recursive: true });

			for (const file of ["page-desktop.png", "page-mobile.png"])
				writeFileSync(join(baselinesDir, file), "original");
			writeFileSync(join(currentDir, "unrelated.png"), "unrelated");
			writeFileSync(join(currentDir, "page-desktop.png"), Buffer.from("new1"));
			writeFileSync(join(currentDir, "page-mobile.png"), Buffer.from("new2"));

			const result = vrtUpdate({ all: true });
			expect(result.ok).toBe(true);
			expect(result.ok && result.data).toContain("Updated 2 baseline(s)");
			expect(existsSync(join(baselinesDir, "page-desktop.png"))).toBe(true);
			expect(existsSync(join(baselinesDir, "page-mobile.png"))).toBe(true);
			expect(
				readFileSync(join(baselinesDir, "page-desktop.png"), "utf-8"),
			).toBe("new1");
		});

		test("--only copies specific files", async () => {
			const currentDir = join(TEST_VRT_DIR, "current");
			const baselinesDir = join(TEST_VRT_DIR, "baselines");
			mkdirSync(currentDir, { recursive: true });
			mkdirSync(baselinesDir, { recursive: true });

			writeFileSync(join(currentDir, "page-desktop.png"), Buffer.from("d"));
			for (const file of ["page-desktop.png", "page-mobile.png"])
				writeFileSync(join(baselinesDir, file), "original");
			writeFileSync(join(currentDir, "page-mobile.png"), Buffer.from("m"));

			const result = vrtUpdate({ name: "page-desktop" });
			expect(result.ok).toBe(true);
			expect(result.ok && result.data).toContain("Updated 1 baseline(s)");
			expect(existsSync(join(baselinesDir, "page-desktop.png"))).toBe(true);
			expect(readFileSync(join(baselinesDir, "page-mobile.png"), "utf-8")).toBe(
				"original",
			);
		});

		test("--only with no matches returns error", async () => {
			const currentDir = join(TEST_VRT_DIR, "current");
			mkdirSync(currentDir, { recursive: true });
			writeFileSync(join(currentDir, "page-desktop.png"), Buffer.from("d"));

			const result = vrtUpdate({ name: "nonexistent" });
			expect(result.ok).toBe(false);
			expect(!result.ok && result.error).toContain("No matching screenshots");
		});
	});

	describe("baseline", () => {
		test("rejects malformed files, invalid dimensions, path components and unknown fields before capture", async () => {
			vrtInit();
			const { page, screenshot } = screenshotPage();
			for (const raw of [
				"{",
				...[
					{ unknown: true },
					{ viewports: [{ name: "bad", width: 0, height: 480 }] },
					{ pages: [{ name: "../outside", url: "https://example.com" }] },
					{ waitAfterNavigation: "unknown" },
				].map((v) => JSON.stringify(v)),
			]) {
				writeFileSync(join(TEST_VRT_DIR, "config.json"), raw);
				await expect(
					vrtBaseline(page, ["https://example.com/"]),
				).rejects.toThrow();
			}
			expect(screenshot).not.toHaveBeenCalled();
		});
		test("a second failed load cannot publish a partial baseline or comparison", async () => {
			vrtInit();
			const url = "https://example.com/";
			await vrtBaseline(screenshotPage(0).page, [url]);
			const dir = join(TEST_VRT_DIR, "baselines");
			const name = join(dir, "home-mobile.png");
			const initial = readFileSync(name);
			for (const run of [
				(page: Page) => vrtBaseline(page, [url]),
				(page: Page) => vrtCheck(page, { url: [url] }),
			]) {
				let calls = 0;
				const { page } = screenshotPage(255);
				page.goto = async () =>
					({
						ok: () => ++calls === 1,
						status: () => 404,
						url: () => url,
					}) as never;
				await expect(run(page)).rejects.toThrow("HTTP 404");
				expect(readFileSync(name)).toEqual(initial);
				expect(readdirSync(dir)).toHaveLength(2);
				expect(readdirSync(join(TEST_VRT_DIR, "current"))).toEqual([]);
			}
		});
		test("returns error when no pages configured", async () => {
			vrtInit();
			// baseline without --url and empty config.pages should fail
			const result = await vrtBaseline(screenshotPage().page);
			expect(result.ok).toBe(false);
			expect(!result.ok && result.error).toContain("No pages configured");
		});
	});

	test("check fails before capturing if any requested target lacks a baseline", async () => {
		const home = "https://example.com/";
		const second = "https://example.com/second";
		await vrtBaseline(screenshotPage().page, [home]);
		const { page, screenshot } = screenshotPage();

		expect(await vrtCheck(page, { url: [home, second] })).toMatchObject({
			ok: false,
			error: expect.stringContaining(
				"Missing baseline screenshots: second-mobile.png",
			),
		});
		expect(screenshot).not.toHaveBeenCalled();
	});

	test("baseline rejects two URLs that map to the same screenshot filename", async () => {
		const { page, screenshot } = screenshotPage();
		await expect(
			vrtBaseline(page, ["https://example.com/", "https://example.net/"]),
		).rejects.toThrow("Multiple VRT targets produce home-mobile.png");
		expect(screenshot).not.toHaveBeenCalled();
	});

	test("check and update treat screenshots and diff artifacts separately", async () => {
		const url = "https://example.com/";
		vrtInit();
		writeFileSync(
			join(TEST_VRT_DIR, "config.json"),
			JSON.stringify({
				viewports: [
					{ name: "desktop-diff", width: 1440, height: 900 },
					{ name: "desktop", width: 1440, height: 900 },
				],
			}),
		);
		await vrtBaseline(screenshotPage().page, [url]);
		expect(
			await vrtCheck(screenshotPage(255).page, { url: [url] }),
		).toMatchObject({ ok: false });
		const currentDir = join(TEST_VRT_DIR, "current");
		const diffsDir = join(TEST_VRT_DIR, "diffs");
		const screenshots = ["home-desktop-diff.png", "home-desktop.png"];
		expect(readdirSync(currentDir).sort()).toEqual(screenshots);
		expect(readdirSync(diffsDir).sort()).toEqual([
			"home-desktop-diff-diff.png",
			"home-desktop-diff.png",
		]);

		// Ignore unrelated images regardless of naming convention.
		writeFileSync(
			join(currentDir, "home-desktop-diff-diff.png"),
			Buffer.from("stale diff"),
		);
		expect(vrtUpdate({ all: true })).toMatchObject({
			ok: true,
			data: expect.stringContaining("Updated 2 baseline(s)"),
		});
		expect(readdirSync(join(TEST_VRT_DIR, "baselines")).sort()).toEqual(
			screenshots,
		);
		expect(
			await vrtCheck(screenshotPage(255).page, { url: [url], json: true }),
		).toMatchObject({ ok: true, data: { passCount: 2 } });
	});
});
