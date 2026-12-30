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
import { join } from "node:path";
import { errors } from "playwright";
import {
	type CaptureOptions,
	PageImages,
} from "../packages/core/src/browser/capture.ts";
import { desktop, PageDisplay } from "../packages/core/src/browser/display.ts";
import { createRefState } from "../packages/core/src/browser/refs.ts";
import { handlePdf } from "../packages/core/src/commands/pdf.ts";
import {
	handleScreenshot,
	type ScreenshotOptions,
} from "../packages/core/src/commands/screenshot.ts";
import { displayFixture } from "./support/display.ts";

const TEST_DIR = join(import.meta.dir, ".tmp-screenshot");
function mockPage(frameCount = 1) {
	const fixture = displayFixture(frameCount);
	const frame = { dispose: mock(async () => {}) };
	const waitForFunction = mock(async () => frame);
	Object.assign(fixture.page, { waitForFunction });
	const images = new PageImages(new PageDisplay(fixture.client, desktop()));
	const capture = mock((options: CaptureOptions) =>
		images.take(fixture.page, options),
	);
	return {
		...fixture,
		capture,
		images,
		frame,
		waitForFunction,
		target: () => fixture.page,
	};
}

function takeScreenshot(
	page: Parameters<typeof handleScreenshot>[0],
	input: ScreenshotOptions,
	options: { defaultDir?: string; retention?: string } = {},
) {
	return handleScreenshot(page, input, {
		identity: { id: "fixture-tab", refs: createRefState() },
		...options,
	});
}

beforeEach(() => {
	mkdirSync(TEST_DIR, { recursive: true });
});

afterEach(() => {
	rmSync(TEST_DIR, { recursive: true, force: true });
});

describe("screenshot command", () => {
	const unavailable = new Error(
		"send: Protocol error (Page.captureScreenshot): Unable to capture screenshot",
	);
	test("only scaled or clipped captures with child frames wait for paint after restoring the display", async () => {
		for (const [dpr, frames, viewport, waits] of [
			[1, 2, true, 0],
			[1.5, 2, true, 1],
			[2, 1, true, 0],
			[1, 1, false, 0],
			[1, 2, false, 1],
			[2, 2, false, 1],
		] as const) {
			const { actual, send, page, images, waitForFunction, frame } =
				mockPage(frames);
			actual.dpr = dpr;
			actual.touchPoints = 5;
			waitForFunction.mockImplementationOnce(async () => {
				expect(send.mock.calls.at(-1)?.[0]).toBe(
					viewport
						? "Page.captureScreenshot"
						: "Emulation.setTouchEmulationEnabled",
				);
				return frame;
			});
			await images.sample(page, { viewport });
			expect(waitForFunction).toHaveBeenCalledTimes(waits);
			expect(frame.dispose).toHaveBeenCalledTimes(waits);
			expect(
				send.mock.calls.filter(([name]) => name === "Page.captureScreenshot"),
			).toHaveLength(1);
		}
	});
	test("cancellation during post-capture paint releases the document without publishing a file", async () => {
		const { actual, page, images, waitForFunction, frame, doc } = mockPage(2);
		actual.dpr = 2;
		doc.dispose = mock(async () => {});
		const path = join(TEST_DIR, "cancelled-paint.png");
		const controller = new AbortController();
		const reply = Promise.withResolvers<typeof frame>();
		waitForFunction.mockImplementationOnce(() => {
			controller.abort(new Error("cancelled after capture"));
			return reply.promise;
		});
		try {
			await expect(
				images.take(page, { path, viewport: true }, controller.signal),
			).rejects.toThrow("cancelled after capture");
			expect(doc.dispose).toHaveBeenCalledTimes(1);
			expect(existsSync(path)).toBe(false);
		} finally {
			reply.resolve(frame);
		}
	});
	test("cancellation during clipped display restoration skips the paint wait", async () => {
		const { actual, page, images, waitForFunction, send } = mockPage(2);
		actual.touchPoints = 5;
		const controller = new AbortController();
		send.mockResolvedValueOnce({ data: "" });
		send.mockImplementationOnce(async () => {
			controller.abort(new Error("cancelled during restoration"));
			return {};
		});
		await expect(
			images.sample(page, { viewport: false }, controller.signal),
		).rejects.toThrow("cancelled during restoration");
		expect(waitForFunction).not.toHaveBeenCalled();
	});
	test("retries a missing Chrome frame once without replaying the page action", async () => {
		const { send, page, images, waitForFunction, frame } = mockPage();
		send.mockRejectedValueOnce(unavailable);
		waitForFunction.mockImplementationOnce(async () => {
			expect(send).toHaveBeenCalledTimes(1);
			return frame;
		});
		await images.sample(page, { viewport: true });
		expect(frame.dispose).toHaveBeenCalledTimes(1);
		expect(send.mock.calls.map(([name]) => name)).toEqual([
			"Page.captureScreenshot",
			"Page.captureScreenshot",
		]);
		for (const [, params] of send.mock.calls)
			expect(params).toMatchObject({ format: "png", optimizeForSpeed: true });
	});
	test("a throttled tab can still capture after the optional paint wait expires", async () => {
		const { send, page, images, waitForFunction } = mockPage();
		send.mockRejectedValueOnce(unavailable);
		waitForFunction.mockRejectedValueOnce(new errors.TimeoutError("hidden"));
		await images.sample(page, { viewport: true });
		expect(waitForFunction).toHaveBeenCalledTimes(1);
		expect(send).toHaveBeenCalledTimes(2);
	});
	test("cancellation during the paint wait prevents the second capture", async () => {
		const { send, page, images, waitForFunction, frame } = mockPage();
		const controller = new AbortController();
		send.mockRejectedValueOnce(unavailable);
		waitForFunction.mockImplementationOnce(async () => {
			controller.abort(new Error("cancelled during paint"));
			return frame;
		});
		await expect(
			images.sample(page, { viewport: true }, controller.signal),
		).rejects.toThrow("cancelled during paint");
		expect(frame.dispose).toHaveBeenCalledTimes(1);
		expect(send).toHaveBeenCalledTimes(1);
	});
	test("does not loop, repeat transport failures or retry after cancellation", async () => {
		for (const error of [unavailable, new Error("Target closed")]) {
			const { send, page, images, waitForFunction } = mockPage();
			send.mockRejectedValue(error);
			await expect(images.sample(page, { viewport: true })).rejects.toThrow(
				error.message,
			);
			expect(send).toHaveBeenCalledTimes(error === unavailable ? 2 : 1);
			expect(waitForFunction).toHaveBeenCalledTimes(
				error === unavailable ? 1 : 0,
			);
		}
		const { send, page, images } = mockPage();
		const controller = new AbortController();
		send.mockImplementationOnce(async () => {
			controller.abort();
			throw unavailable;
		});
		await expect(
			images.sample(page, { viewport: true }, controller.signal),
		).rejects.toThrow();
		expect(send).toHaveBeenCalledTimes(1);
	});
	test("full-page screenshot with explicit path", async () => {
		const page = mockPage();
		const outPath = join(TEST_DIR, "test.png");
		const res = await takeScreenshot(page, { out: outPath, full: true });

		expect(res.ok).toBe(true);
		expect(page.waitForFunction).not.toHaveBeenCalled();
		if (res.ok) {
			expect(res.data).toBe(outPath);
		}
		expect(page.capture).toHaveBeenCalledWith(
			expect.objectContaining({ path: outPath, viewport: false }),
		);
	});

	test("full-page screenshot with auto-generated path", async () => {
		const page = mockPage();
		const res = await takeScreenshot(
			page,
			{ full: true },
			{ defaultDir: TEST_DIR },
		);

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
					takeScreenshot(
						{
							target: () => {
								throw new Error("Viewport capture must not resolve a frame");
							},
							capture: async (options: CaptureOptions) => {
								const receipt = await mockPage().capture(options);
								await Bun.write(options.path, capture);
								return receipt;
							},
						},
						{},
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
					handlePdf({
						pdf: ({ path }: { path: string }) => Bun.write(path, capture),
					} as never),
				),
			);
			const captures = await Promise.all(
				results.map(async (result) => {
					expect(result.ok).toBe(true);
					const attachment = result.attachments?.[0];
					expect(attachment?.contentType).toBe("application/pdf");
					if (!attachment) throw new Error("Missing PDF");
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
		const res = await takeScreenshot(page, { out: outPath });

		expect(res.ok).toBe(true);
		expect(page.capture).toHaveBeenCalledWith(
			expect.objectContaining({ path: outPath, viewport: true }),
		);
	});

	test("classic scrollbar pixels do not stretch viewport coordinates or accept clicks", async () => {
		const { actual, capture, images, page, send } = mockPage();
		actual.visual.width = actual.width - 15;
		const shot = await capture({
			path: join(TEST_DIR, "bars.png"),
			viewport: true,
		});
		expect(shot.css.width).toBe(actual.width);
		// The mock PNG is a single pixel. Its midpoint maps to half the whole surface.
		expect(
			await images.point(page, shot.screenshotId, { x: 0.5, y: 0 }),
		).toEqual({ x: 720, y: 0 });
		await expect(
			images.point(page, shot.screenshotId, { x: 0.999, y: 0 }),
		).rejects.toMatchObject({ code: "OUTSIDE_VIEWPORT" });
		expect(send).not.toHaveBeenCalledWith(
			"Emulation.clearDeviceMetricsOverride",
		);
	});
	test("element screenshot with --selector", async () => {
		const page = mockPage();
		const outPath = join(TEST_DIR, "element.png");
		const res = await takeScreenshot(page, {
			out: outPath,
			selector: ".app-header",
		});

		expect(res.ok).toBe(true);
		expect(page.methods.locator).toHaveBeenCalledWith(".app-header");
		expect(page.send).toHaveBeenCalledWith(
			"Page.captureScreenshot",
			{
				format: "png",
				optimizeForSpeed: true,
				clip: { ...page.element, scale: 1 },
				captureBeyondViewport: true,
			},
			expect.any(Object),
		);
	});

	test("--selector with no matching element returns error", async () => {
		const page = mockPage();
		page.count.mockResolvedValue(0);
		const res = await takeScreenshot(page, { selector: ".nonexistent" });

		expect(res.ok).toBe(false);
		if (!res.ok) {
			expect(res.error).toContain(".nonexistent");
		}
	});

	test("ambiguous element screenshots never capture the first match", async () => {
		const page = mockPage();
		page.count.mockResolvedValue(2);
		expect(await takeScreenshot(page, { selector: "button" })).toMatchObject({
			ok: false,
			error: expect.stringContaining("2 elements"),
		});
		expect(page.capture).not.toHaveBeenCalled();
	});
	test("creates parent directories for output path", async () => {
		const page = mockPage();
		const deepPath = join(TEST_DIR, "deep", "nested", "dir", "shot.png");
		const res = await takeScreenshot(page, { out: deepPath });

		expect(res.ok).toBe(true);
		// Parent dir should have been created
		expect(existsSync(join(TEST_DIR, "deep", "nested", "dir"))).toBe(true);
	});

	test("falls back to viewport when page too tall", async () => {
		const page = mockPage();
		page.actual.content.height = 20_000;
		const outPath = join(TEST_DIR, "tall.png");
		const res = await takeScreenshot(page, { out: outPath, full: true });

		expect(res.ok).toBe(true);
		if (res.ok) {
			expect(res.data).toContain("too tall");
		}
		expect(page.send).toHaveBeenCalledWith(
			"Page.captureScreenshot",
			expect.objectContaining({
				captureBeyondViewport: false,
				clip: undefined,
			}),
			expect.any(Object),
		);
	});

	test("a missing capture reply cannot hold display cleanup or save a late file", async () => {
		const { actual, send, images, page } = mockPage();
		actual.touchPoints = 5;
		const path = join(TEST_DIR, "cancelled.png");
		const controller = new AbortController();
		const reply = Promise.withResolvers<{ data: string }>();
		send.mockImplementationOnce(() => {
			controller.abort(new Error("expired"));
			return reply.promise;
		});
		await expect(
			images.take(page, { path, viewport: false }, controller.signal),
		).rejects.toThrow("expired");
		expect(send).toHaveBeenLastCalledWith(
			"Emulation.setTouchEmulationEnabled",
			{ enabled: true, maxTouchPoints: 5 },
		);
		reply.reject(new Error("late"));
		await Bun.sleep(0);
		expect(existsSync(path)).toBe(false);
	});

	test("failed clipped captures restore touch and release the document", async () => {
		const { actual, send, doc, capture, waitForFunction } = mockPage(2);
		actual.touchPoints = 5;
		doc.dispose = mock(async () => {});
		send.mockRejectedValueOnce(new Error("capture interrupted"));
		await expect(
			capture({ path: join(TEST_DIR, "failed.png"), viewport: false }),
		).rejects.toThrow("capture interrupted");
		expect(waitForFunction).not.toHaveBeenCalled();
		expect(send).toHaveBeenLastCalledWith(
			"Emulation.setTouchEmulationEnabled",
			{ enabled: true, maxTouchPoints: 5 },
		);
		expect(doc.dispose).toHaveBeenCalledTimes(1);
	});
	test("changed layout is not published as a coordinate source", async () => {
		const { methods, actual, images, capture, page } = mockPage();
		methods.evaluate
			.mockResolvedValueOnce(structuredClone(actual))
			.mockResolvedValueOnce({ ...actual, width: 1050 });
		const shot = await capture({
			path: join(TEST_DIR, "unstable.png"),
			viewport: true,
		});
		expect(shot.usable).toBe(false);
		await expect(
			images.point(page, shot.screenshotId, { x: 0, y: 0 }),
		).rejects.toMatchObject({ code: "STALE_SCREENSHOT" });
	});
	test("JPEG screenshots keep the default encoder", async () => {
		const { capture, send } = mockPage();
		await capture({ path: join(TEST_DIR, "image.jpg"), viewport: true });
		expect(send).toHaveBeenCalledWith(
			"Page.captureScreenshot",
			{ format: "jpeg", captureBeyondViewport: false, clip: undefined },
			expect.any(Object),
		);
	});
	test("a diagnostic image does not displace a measured screenshot", async () => {
		const { images, capture, page, send } = mockPage();
		const shot = await capture({
			path: join(TEST_DIR, "source.png"),
			viewport: false,
			locator: page.locator("div"),
		});
		await images.save(page, {
			path: join(TEST_DIR, "diagnostic.png"),
			viewport: true,
		});
		expect(send).toHaveBeenLastCalledWith(
			"Page.captureScreenshot",
			{ format: "png", captureBeyondViewport: false, clip: undefined },
			expect.any(Object),
		);
		expect(
			await images.point(page, shot.screenshotId, { x: 0.5, y: 0.5 }),
		).toEqual({ x: 50, y: 45 });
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
		const res = await takeScreenshot(
			page,
			{ out: outPath },
			{
				retention: "1h",
				defaultDir: screenshotsDir,
			},
		);

		expect(res.ok).toBe(true);
		expect(existsSync(outPath)).toBe(true);
		expect(existsSync(oldPath)).toBe(false);
	});
});
