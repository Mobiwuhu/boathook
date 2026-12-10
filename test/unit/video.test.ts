import { afterEach, describe, expect, mock, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright";
import {
	createVideoState,
	handleVideo,
	listVideoFiles,
	type VideoState,
} from "../../packages/core/src/commands/video.ts";

const recordingDirectories = new Set<string>();

afterEach(() => {
	for (const directory of recordingDirectories) {
		rmSync(directory, { recursive: true, force: true });
	}
	recordingDirectories.clear();
});

/**
 * Build a mock BrowserContext + Browser for video tests.
 *
 * The mock browser creates contexts that behave as follows:
 * - newContext() returns a mock context with newPage(), close(), addCookies()
 * - newPage() returns a mock page with video(), goto(), url(), viewportSize()
 * - video() returns a mock video with saveAs(), path()
 */
function mockSetup(opts?: {
	contextFail?: boolean;
	gotoFail?: boolean;
	closeFail?: boolean;
	saveAsFail?: boolean;
	noBrowser?: boolean;
	videoPath?: string;
}) {
	const videoPath = opts?.videoPath ?? "/tmp/fake-video.webm";

	const mockVideo = {
		saveAs: opts?.saveAsFail
			? mock(() => Promise.reject(new Error("saveAs failed")))
			: mock((path: string) => {
					// Simulate writing the video file
					mkdirSync(join(path, ".."), { recursive: true });
					writeFileSync(path, "fake-video-data");
					return Promise.resolve();
				}),
		path: mock(() => Promise.resolve(videoPath)),
	};

	const recordingPage = {
		video: () => mockVideo,
		goto: opts?.gotoFail
			? mock(() => Promise.reject(new Error("goto failed")))
			: mock(() => Promise.resolve()),
		url: () => "about:blank",
		viewportSize: () => ({ width: 1280, height: 720 }),
	};

	const recordingContext = {
		newPage: mock(() => Promise.resolve(recordingPage)),
		close: opts?.closeFail
			? mock(() => Promise.reject(new Error("close failed")))
			: mock(() => Promise.resolve()),
		addCookies: mock(() => Promise.resolve()),
	};

	const mockBrowser = {
		newContext: opts?.contextFail
			? mock(() => Promise.reject(new Error("context creation failed")))
			: mock(({ recordVideo }: { recordVideo: { dir: string } }) => {
					recordingDirectories.add(recordVideo.dir);
					return Promise.resolve(recordingContext);
				}),
	};

	const currentPage = {
		url: () => "https://example.com",
		viewportSize: () => ({ width: 1440, height: 900 }),
		video: () => null,
	};

	const context = {
		browser: () => (opts?.noBrowser ? null : mockBrowser),
		cookies: mock(() => Promise.resolve([{ name: "sid", value: "abc" }])),
	} as never;

	const tabState = { page: currentPage as unknown as Page };
	const runVideo = (
		state: VideoState,
		args: string[],
		options?: Partial<Parameters<typeof handleVideo>[4]>,
		target = tabState,
	) =>
		handleVideo(context, state, target.page, args, {
			replacePage(page) {
				target.page = page;
				return true;
			},
			...options,
		});

	return {
		runVideo,
		tabState,
		currentPage,
		recordingPage,
		recordingContext,
		mockBrowser,
		mockVideo,
	};
}

describe("video subcommand routing", () => {
	test("returns usage when no args", async () => {
		const { runVideo } = mockSetup();
		const result = await runVideo(createVideoState(), []);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("Usage:");
			expect(result.error).toContain("video start");
			expect(result.error).toContain("video stop");
		}
	});

	test("returns error for unknown subcommand", async () => {
		const { runVideo } = mockSetup();
		const result = await runVideo(createVideoState(), ["foobar"]);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("Unknown video subcommand");
			expect(result.error).toContain("start");
			expect(result.error).toContain("stop");
		}
	});
});

describe("video start", () => {
	test("starts recording with default settings", async () => {
		const { runVideo, tabState, mockBrowser, recordingPage } = mockSetup();
		const state = createVideoState();

		const result = await runVideo(state, ["start"]);

		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data).toContain("Video recording started");
			expect(result.data).toContain("1440x900"); // current viewport
		}

		expect(state.recording?.page).toBe(recordingPage);
		// tabState.page should now be the recording page
		expect(tabState.page).toBe(recordingPage);
		// browser.newContext should have been called with recordVideo
		expect(mockBrowser.newContext).toHaveBeenCalledTimes(1);
	});

	test("starts recording with custom size", async () => {
		const { runVideo } = mockSetup();
		const state = createVideoState();

		const result = await runVideo(state, ["start", "--size", "640x480"]);

		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data).toContain("640x480");
		}
	});

	test("returns error for invalid size format", async () => {
		const { runVideo } = mockSetup();
		const result = await runVideo(createVideoState(), [
			"start",
			"--size",
			"invalid",
		]);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("Invalid size format");
		}
	});

	test("returns error if already recording", async () => {
		const { runVideo } = mockSetup();
		const state = createVideoState();
		await runVideo(state, ["start"]);

		const result = await runVideo(state, ["start"]);

		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("already in progress");
		}
	});

	test("returns error if browser not available", async () => {
		const { runVideo } = mockSetup({ noBrowser: true });
		const result = await runVideo(createVideoState(), ["start"]);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("Browser instance not available");
		}
	});

	test("returns error if context creation fails", async () => {
		const { runVideo } = mockSetup({ contextFail: true });
		const result = await runVideo(createVideoState(), ["start"]);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("Failed to start video recording");
		}
	});

	test("copies cookies to recording context", async () => {
		const { runVideo, recordingContext } = mockSetup();
		const state = createVideoState();

		await runVideo(state, ["start"]);

		expect(recordingContext.addCookies).toHaveBeenCalledTimes(1);
		expect(recordingContext.addCookies).toHaveBeenCalledWith([
			{ name: "sid", value: "abc" },
		]);
	});

	test("navigates recording page to current URL", async () => {
		const { runVideo, recordingPage } = mockSetup();
		const state = createVideoState();

		await runVideo(state, ["start"]);

		expect(recordingPage.goto).toHaveBeenCalledTimes(1);
		expect(recordingPage.goto).toHaveBeenCalledWith("https://example.com", {
			waitUntil: "domcontentloaded",
		});
	});

	test("closes the recording context if the originating tab is gone", async () => {
		const { runVideo, recordingContext } = mockSetup();
		const state = createVideoState();

		const result = await runVideo(state, ["start"], {
			replacePage: () => false,
		});

		expect(result).toEqual({
			ok: false,
			error:
				"Failed to start video recording: The recording page or its tab has closed.",
		});
		expect(recordingContext.close).toHaveBeenCalledTimes(1);
		expect(state.recording).toBeUndefined();
	});
});

describe("video stop", () => {
	test("returns error if not recording", async () => {
		const { runVideo } = mockSetup();
		const result = await runVideo(createVideoState(), ["stop"]);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("No video recording in progress");
		}
	});

	test("stops after switching tabs and restores the originating page", async () => {
		const {
			runVideo,
			tabState,
			currentPage,
			recordingPage,
			recordingContext,
			mockVideo,
		} = mockSetup();
		const outDir = join(tmpdir(), `boathook-video-out-${Date.now()}`);
		const outPath = join(outDir, "test-video.webm");
		const otherPage = { video: mock(() => null) } as unknown as Page;
		const otherTab = { page: otherPage };
		const state = createVideoState();

		try {
			await runVideo(state, ["start"]);
			expect(tabState.page).toBe(recordingPage);

			const result = await runVideo(
				state,
				["stop", "--out", outPath],
				undefined,
				otherTab,
			);
			expect(result).toMatchObject({
				ok: true,
				data: expect.stringContaining(outPath),
			});
			expect(recordingContext.close).toHaveBeenCalledTimes(1);
			expect(mockVideo.saveAs).toHaveBeenCalledWith(outPath);
			expect(tabState.page).toBe(currentPage);
			expect(otherTab.page).toBe(otherPage);
			expect(state.recording).toBeUndefined();
		} finally {
			rmSync(outDir, { recursive: true, force: true });
		}
	});

	test("restores original page even on error", async () => {
		const { runVideo, tabState, currentPage } = mockSetup({ closeFail: true });
		const state = createVideoState();
		const outDir = join(tmpdir(), `boathook-video-close-error-${Date.now()}`);
		try {
			await runVideo(state, ["start"]);
			const result = await runVideo(state, [
				"stop",
				"--out",
				join(outDir, "test.webm"),
			]);
			expect(result).toMatchObject({
				ok: false,
				error: expect.stringContaining("Failed to stop video recording"),
			});
			expect(tabState.page).toBe(currentPage);
		} finally {
			rmSync(outDir, { recursive: true, force: true });
		}
	});

	test("stop applies retention cleanup after saving", async () => {
		const { runVideo } = mockSetup();
		const videosDir = join(tmpdir(), `boathook-videos-retention-${Date.now()}`);
		mkdirSync(videosDir, { recursive: true });
		const oldPath = join(videosDir, "old-video.webm");
		writeFileSync(oldPath, "old-video");
		const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000);
		utimesSync(oldPath, oldTime, oldTime);
		const state = createVideoState();
		const outPath = join(videosDir, "new-video.webm");

		try {
			await runVideo(state, ["start"]);
			const result = await runVideo(state, ["stop", "--out", outPath], {
				videosDir,
				retention: "1h",
			});
			expect(result.ok).toBe(true);
			expect(existsSync(outPath)).toBe(true);
			expect(existsSync(oldPath)).toBe(false);
		} finally {
			rmSync(videosDir, { recursive: true, force: true });
		}
	});
});

describe("video status", () => {
	test("reports no recording active", async () => {
		const { runVideo } = mockSetup();
		const result = await runVideo(createVideoState(), ["status"]);
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data).toContain("No video recording active");
		}
	});

	test("reports recording in progress with elapsed time", async () => {
		const { runVideo } = mockSetup();
		const state = createVideoState();
		await runVideo(state, ["start"]);

		const result = await runVideo(state, ["status"]);

		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data).toContain("Video recording in progress");
			expect(result.data).toMatch(/\d+s elapsed/);
		}
	});
});

describe("video list", () => {
	test("handles empty or missing videos directory", async () => {
		const { runVideo } = mockSetup();
		const result = await runVideo(createVideoState(), ["list"]);
		expect(result.ok).toBe(true);
		if (result.ok) {
			// Either "No videos found" or lists videos from user's machine
			expect(typeof result.data).toBe("string");
		}
	});
});

describe("video clean", () => {
	test("supports dry-run cleanup for old videos", async () => {
		const videosDir = join(tmpdir(), `boathook-videos-clean-${Date.now()}`);
		mkdirSync(videosDir, { recursive: true });
		const oldPath = join(videosDir, "old-video.webm");
		const newPath = join(videosDir, "new-video.webm");
		writeFileSync(oldPath, "old-video");
		writeFileSync(newPath, "new-video");
		const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000);
		utimesSync(oldPath, oldTime, oldTime);

		const { runVideo } = mockSetup();
		const result = await runVideo(
			createVideoState(),
			["clean", "--older-than", "1h", "--dry-run"],
			{
				videosDir,
			},
		);

		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data).toContain("Would delete 1 video");
			expect(result.data).toContain("old-video.webm");
		}
		expect(existsSync(oldPath)).toBe(true);
		expect(existsSync(newPath)).toBe(true);

		rmSync(videosDir, { recursive: true, force: true });
	});
});

describe("listVideoFiles", () => {
	test("returns an array", () => {
		const files = listVideoFiles();
		expect(Array.isArray(files)).toBe(true);
	});

	test("each entry has required fields", () => {
		const files = listVideoFiles();
		for (const f of files) {
			expect(typeof f.name).toBe("string");
			expect(typeof f.path).toBe("string");
			expect(f.mtime).toBeInstanceOf(Date);
			expect(typeof f.sizeBytes).toBe("number");
		}
	});
});
