import {
	afterEach,
	beforeEach,
	describe,
	expect,
	mock,
	setSystemTime,
	test,
} from "bun:test";
import {
	existsSync,
	mkdirSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { handlePdf } from "../packages/core/src/commands/pdf.ts";
import { handleScreenshot } from "../packages/core/src/commands/screenshot.ts";

const TEST_DIR = join(import.meta.dir, ".tmp-screenshot");

function mockPage(overrides: Record<string, unknown> = {}) {
	const screenshot = mock(({ path }: { path?: string }) => {
		if (path) {
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, "fake-image");
		}
		return Promise.resolve();
	});

	return {
		screenshot,
		evaluate: mock(() => Promise.resolve(1000)),
		locator: mock(() => ({
			first: () => ({
				screenshot,
				count: mock(() => Promise.resolve(1)),
			}),
			count: mock(() => Promise.resolve(1)),
		})),
		...overrides,
	} as never;
}

beforeEach(() => {
	mkdirSync(TEST_DIR, { recursive: true });
});

afterEach(() => {
	rmSync(TEST_DIR, { recursive: true, force: true });
});

describe("screenshot command", () => {
	test("full-page screenshot with explicit path", async () => {
		const page = mockPage();
		const outPath = join(TEST_DIR, "test.png");
		const res = await handleScreenshot(page, ["--out", outPath]);

		expect(res.ok).toBe(true);
		if (res.ok) {
			expect(res.data).toBe(outPath);
		}
		expect(page.screenshot).toHaveBeenCalledWith(
			expect.objectContaining({ path: outPath, fullPage: true }),
		);
	});

	test("full-page screenshot with auto-generated path", async () => {
		const page = mockPage();
		const res = await handleScreenshot(page, [], { defaultDir: TEST_DIR });

		expect(res.ok).toBe(true);
		if (res.ok) {
			expect(res.data).toMatch(/\.png$/);
			expect(res.data).toContain("screenshot-");
		}
	});

	test("concurrent default screenshots retain their own captures at the same time", async () => {
		setSystemTime(new Date("2026-01-01T00:00:00Z"));
		try {
			const results = await Promise.all(
				["first", "second"].map((capture) =>
					handleScreenshot(
						mockPage({
							screenshot: ({ path }: { path: string }) =>
								Bun.write(path, capture),
						}),
						["--viewport"],
						{ defaultDir: TEST_DIR },
					),
				),
			);
			const captures = await Promise.all(
				results.map(async (result) => {
					expect(result.ok).toBe(true);
					const path = result.attachments?.[0]?.path;
					if (!path) throw new Error("Missing screenshot attachment");
					return Bun.file(path).text();
				}),
			);
			expect(captures).toEqual(["first", "second"]);
		} finally {
			setSystemTime();
		}
	});

	test("concurrent default PDFs retain their own captures at the same time", async () => {
		const previous = process.env.BOATHOOK_ARTIFACT_DIR;
		process.env.BOATHOOK_ARTIFACT_DIR = TEST_DIR;
		setSystemTime(new Date("2026-01-01T00:00:00Z"));
		try {
			const results = await Promise.all(
				["first", "second"].map((capture) =>
					handlePdf(
						mockPage({
							pdf: ({ path }: { path: string }) => Bun.write(path, capture),
						}),
						[],
					),
				),
			);
			const captures = await Promise.all(
				results.map(async (result) => {
					expect(result.ok).toBe(true);
					const attachment = result.attachments?.[0];
					expect(attachment?.contentType).toBe("application/pdf");
					if (!attachment) throw new Error("Missing PDF attachment");
					return Bun.file(attachment.path).text();
				}),
			);
			expect(captures).toEqual(["first", "second"]);
		} finally {
			setSystemTime();
			if (previous === undefined) delete process.env.BOATHOOK_ARTIFACT_DIR;
			else process.env.BOATHOOK_ARTIFACT_DIR = previous;
		}
	});

	test("viewport-only screenshot", async () => {
		const page = mockPage();
		const outPath = join(TEST_DIR, "viewport.png");
		const res = await handleScreenshot(page, ["--out", outPath, "--viewport"]);

		expect(res.ok).toBe(true);
		expect(page.screenshot).toHaveBeenCalledWith(
			expect.objectContaining({ path: outPath, fullPage: false }),
		);
	});

	test("element screenshot with --selector", async () => {
		const elementScreenshot = mock(() => Promise.resolve());
		const page = mockPage({
			locator: mock(() => ({
				first: () => ({
					screenshot: elementScreenshot,
				}),
				count: mock(() => Promise.resolve(1)),
			})),
		});

		const outPath = join(TEST_DIR, "element.png");
		const res = await handleScreenshot(page, [
			"--out",
			outPath,
			"--selector",
			".app-header",
		]);

		expect(res.ok).toBe(true);
		expect(page.locator).toHaveBeenCalledWith(".app-header");
		expect(elementScreenshot).toHaveBeenCalled();
	});

	test("--selector with no matching element returns error", async () => {
		const page = mockPage({
			locator: mock(() => ({
				first: () => ({
					screenshot: mock(() =>
						Promise.reject(new Error("Element not found")),
					),
				}),
				count: mock(() => Promise.resolve(0)),
			})),
		});

		const res = await handleScreenshot(page, ["--selector", ".nonexistent"]);

		expect(res.ok).toBe(false);
		if (!res.ok) {
			expect(res.error).toContain(".nonexistent");
		}
	});

	test("--viewport and --selector together returns error", async () => {
		const page = mockPage();
		const res = await handleScreenshot(page, [
			"--viewport",
			"--selector",
			".header",
		]);

		expect(res.ok).toBe(false);
		if (!res.ok) {
			expect(res.error).toContain("mutually exclusive");
		}
	});

	test("--selector without value returns error", async () => {
		const page = mockPage();
		const res = await handleScreenshot(page, ["--selector"]);

		expect(res.ok).toBe(false);
		if (!res.ok) {
			expect(res.error).toContain("--selector");
		}
	});

	test("creates parent directories for output path", async () => {
		const page = mockPage();
		const deepPath = join(TEST_DIR, "deep", "nested", "dir", "shot.png");
		const res = await handleScreenshot(page, ["--out", deepPath]);

		expect(res.ok).toBe(true);
		// Parent dir should have been created
		expect(existsSync(join(TEST_DIR, "deep", "nested", "dir"))).toBe(true);
	});

	test("falls back to viewport when page too tall", async () => {
		const page = mockPage({
			evaluate: mock(() => Promise.resolve(20_000)),
		});
		const outPath = join(TEST_DIR, "tall.png");
		const res = await handleScreenshot(page, ["--out", outPath]);

		expect(res.ok).toBe(true);
		if (res.ok) {
			expect(res.data).toContain("too tall");
		}
		expect(page.screenshot).toHaveBeenCalledWith(
			expect.objectContaining({ fullPage: false }),
		);
	});

	test("applies retention cleanup after saving a screenshot", async () => {
		const page = mockPage();
		const screenshotsDir = join(TEST_DIR, "retention");
		mkdirSync(screenshotsDir, { recursive: true });

		const oldPath = join(screenshotsDir, "old.png");
		writeFileSync(oldPath, "old-image");
		const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000);
		utimesSync(oldPath, oldTime, oldTime);

		const outPath = join(screenshotsDir, "new.png");
		const res = await handleScreenshot(page, ["--out", outPath], {
			retention: "1h",
			defaultDir: screenshotsDir,
		});

		expect(res.ok).toBe(true);
		expect(existsSync(outPath)).toBe(true);
		expect(existsSync(oldPath)).toBe(false);
	});
});
