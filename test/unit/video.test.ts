import {
	afterEach,
	beforeEach,
	describe,
	expect,
	mock,
	spyOn,
	test,
} from "bun:test";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { BrowserContext, Page } from "playwright";
import {
	resolveFfmpeg,
	videoDimensions,
} from "../../packages/core/src/artifacts/video-export.ts";
import { RecordingTimeline } from "../../packages/core/src/artifacts/video-timeline.ts";
import { BrowserOperations } from "../../packages/core/src/browser/operations.ts";
import { artifactsCommands } from "../../packages/core/src/commands/definitions/artifacts.ts";
import {
	createVideoState,
	parseVideoFps,
	stopVideo,
} from "../../packages/core/src/commands/video.ts";
import { prepareCli } from "../support/commands.ts";

let directory: string;
let previousEncoder: string | undefined;

beforeEach(() => {
	previousEncoder = process.env.BOATHOOK_FFMPEG;
	directory = mkdtempSync(join(tmpdir(), "boathook-video-test-"));
});

afterEach(() => {
	if (previousEncoder === undefined) delete process.env.BOATHOOK_FFMPEG;
	else process.env.BOATHOOK_FFMPEG = previousEncoder;
	rmSync(directory, { recursive: true, force: true });
});

function mockPage({
	failStart = false,
	onReturn = (_step: string) => {},
	noOutput = false,
	bytes = Buffer.from("fake-video-data"),
	viewport = { width: 390, height: 844 },
} = {}) {
	let output: string;
	const finish = mock(async () => {
		if (noOutput) return;
		mkdirSync(dirname(output), { recursive: true });
		writeFileSync(output, bytes);
	});
	const screencast = {
		start: mock(async ({ path }: { path: string }) => {
			if (failStart) throw new Error("screencast could not start");
			output = path;
			onReturn("capture");
			return { dispose: finish };
		}),
	};
	const removeBinding = mock(async () => {});
	const exposeBinding = mock(async () => {
		onReturn("binding");
		return { dispose: removeBinding };
	});
	const removeInit = mock(async () => {});
	const addInitScript = mock(async () => {
		onReturn("init");
		return { dispose: removeInit };
	});
	const evaluate = mock(async () => ({ visual: viewport }));
	const frame = {
		evaluate: mock(async () => {
			onReturn("frame");
		}),
		isDetached: () => false,
	};
	const loadListeners = new Set<() => void>();
	const on = mock((event: string, listener: () => void) => {
		if (event === "load") loadListeners.add(listener);
	});
	const off = mock((event: string, listener: () => void) => {
		if (event === "load") loadListeners.delete(listener);
	});
	const page = {
		frames: () => [frame],
		screencast,
		viewportSize: () => ({ width: 1440, height: 900 }),
		isClosed: () => false,
		exposeBinding,
		addInitScript,
		evaluate,
		on,
		off,
	} as unknown as Page;
	return {
		page,
		screencast,
		finish,
		exposeBinding,
		addInitScript,
		removeBinding,
		removeInit,
		frame,
		on,
		off,
		emitLoad() {
			for (const listener of loadListeners) listener();
		},
	};
}

function setup(retention?: string, json = false) {
	const video = createVideoState({ directory, retention });
	const withPage = mock(async () => {
		throw new Error("No Page is bound for this command");
	});
	const withContext = mock((run: (context: object) => unknown) => run({}));
	function run(args: string[], page?: Page) {
		const [action, ...options] = args;
		const definition = artifactsCommands.video.actions[action ?? ""];
		if (!definition || !("prepare" in definition))
			throw new Error("Missing video leaf");
		const prepared = prepareCli(definition, `video ${action}`, options);
		return prepared.ok
			? prepared.run({
					videoState: video,
					videoStatus: video.status,
					json,
					trace: { capturesScreens: false },
					request: { json },
					withPage: page
						? (start: (context: { page: Page }) => unknown) => start({ page })
						: withPage,
					withContext,
				} as never)
			: prepared;
	}

	return { video, run, withPage, withContext };
}

function createOldVideo() {
	const path = join(directory, "old-video.webm");
	writeFileSync(path, "old-video");
	const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
	utimesSync(path, old, old);
	return path;
}

describe("WebM recording dimensions", () => {
	// Minimal WebM header with an unknown-size Segment and a VP9 track.
	const prefix =
		"1a45dfa3874282847765626d1853806701ffffffffffffff1549a966872ad7b1830f42401654ae6b4020ae9ed7810173c581018381018685565f565039e08b";
	const fields = "ba8201f454b080b0820320";
	const file = (hex: string) => new Blob([Buffer.from(hex, "hex")]);
	test("video stop reports measured dimensions, bytes and elapsed seconds without a duplicate message", async () => {
		const bytes = Buffer.from(prefix + fields, "hex");
		const { run } = setup(undefined, true);
		const path = join(directory, "measured.webm");
		const clock = spyOn(performance, "now").mockReturnValue(0);
		try {
			expect(
				(await run(["start", "--size", "640x480"], mockPage({ bytes }).page))
					.ok,
			).toBe(true);
			clock.mockReturnValue(3500);
			expect(await run(["stop", "--out", path])).toEqual({
				ok: true,
				format: "json",
				data: {
					path,
					size: { width: 800, height: 500 },
					sizeBytes: bytes.length,
					elapsedSeconds: 3,
				},
				attachments: [{ name: "Video", path, contentType: "video/webm" }],
			});
		} finally {
			clock.mockRestore();
		}
	});
	test("reads VP9 track dimensions in either field order without decoding frames", async () => {
		for (const data of [fields, "b082032054b080ba8201f4"]) {
			expect(await videoDimensions(file(prefix + data))).toEqual({
				width: 800,
				height: 500,
			});
		}
	});
	test("ignores invalid sizes, truncated headers and lookalike payloads", async () => {
		const header = file(prefix + fields);
		for (let i = 0; i < header.size; i++)
			expect(await videoDimensions(header.slice(0, i))).toBeUndefined();
		for (const bytes of [
			prefix + fields.replace("0320", "0000"),
			prefix.replace("e08b", "ec8b") + fields,
			"1853806700",
			`18538067ff1654ae6bff${fields}`,
		])
			expect(await videoDimensions(file(bytes))).toBeUndefined();
	});
});

describe("video commands", () => {
	test("publishes only confirmed recording state across start and stop", async () => {
		const { video, run } = setup();
		const begin = Promise.withResolvers<void>();
		const end = Promise.withResolvers<void>();
		const page = {
			on() {},
			off() {},
			screencast: {
				async start({ path }: { path: string }) {
					await begin.promise;
					return {
						async dispose() {
							await end.promise;
							await Bun.write(path, "recorded");
						},
					};
				},
			},
		} as unknown as Page;
		const before = await run(["status"]);
		const starting = video.start(page);
		expect(await run(["status"])).toEqual(before);
		begin.resolve();
		await starting;
		const stopping = video.finish(page);
		expect(await run(["status"])).toMatchObject({
			data: expect.stringContaining("in progress"),
		});
		end.resolve();
		await stopping;
		expect(await run(["status"])).toEqual(before);
	});

	test("uses the original page and viewport by default", async () => {
		const { page, screencast } = mockPage();
		const { video, run } = setup();
		expect(await run(["start"], page)).toMatchObject({
			ok: true,
			data: expect.stringContaining("390x844"),
		});
		expect(screencast.start).toHaveBeenCalledWith({
			path: expect.stringMatching(/recording[.]webm$/),
			size: { width: 390, height: 844 },
		});
		await video.finish(page);
	});

	test("a separate capture size leaves the viewport in place", async () => {
		const { page, screencast } = mockPage();
		const { video, run } = setup();
		await run(["start", "--size", "640x480"], page);
		expect(screencast.start).toHaveBeenCalledWith(
			expect.objectContaining({ size: { width: 640, height: 480 } }),
		);
		expect(page.viewportSize()).toEqual({ width: 1440, height: 900 });
		await video.finish(page);
	});

	test("validates capture size before selecting a page", async () => {
		const { run, withPage } = setup();
		for (const size of ["invalid", "0x720", ""]) {
			expect(await run(["start", "--size", size])).toMatchObject({
				ok: false,
				error: expect.stringContaining("Invalid size format"),
			});
		}
		expect(withPage).not.toHaveBeenCalled();
	});

	test("claims the session recording before awaiting the browser", async () => {
		const first = mockPage();
		const second = mockPage();
		const { video, run } = setup();
		const results = await Promise.all([
			run(["start"], first.page),
			run(["start"], second.page),
		]);
		expect(results[0]?.ok).toBe(true);
		expect(results[1]).toMatchObject({
			ok: false,
			error: expect.stringContaining("already in progress"),
		});
		expect(second.screencast.start).not.toHaveBeenCalled();
		await video.finish(first.page);
	});

	test("a failed start releases the session recording", async () => {
		const { video, run } = setup();
		const bad = mockPage({ failStart: true });
		const good = mockPage();
		expect(await run(["start"], bad.page)).toMatchObject({
			ok: false,
			error: expect.stringContaining("screencast could not start"),
		});
		expect((await run(["start"], good.page)).ok).toBe(true);
		await video.finish(good.page);
	});

	test("stops the recorded Page without selecting a current Page", async () => {
		const { page, finish } = mockPage();
		const { run, withPage, withContext } = setup("1h");
		const old = createOldVideo();
		const out = join(directory, "output", "new.webm");
		await run(["start"], page);
		expect(await run(["stop", "--out", out])).toMatchObject({
			ok: true,
			data: expect.stringContaining(out),
		});
		expect(finish).toHaveBeenCalledTimes(1);
		expect(await Bun.file(out).text()).toBe("fake-video-data");
		expect(existsSync(old)).toBe(false);
		expect(withPage).not.toHaveBeenCalled();
		expect(withContext).toHaveBeenCalledTimes(1);
	});

	test("returns the saved WebM path and attachment in JSON with and without --out", async () => {
		const { run } = setup(undefined, true);
		const out = join(directory, "output", "录屏 1.webm");
		for (const args of [[], ["--out", out]]) {
			expect(await run(["start"], mockPage().page)).toMatchObject({
				ok: true,
				data: {
					recording: true,
					shared: false,
					size: { width: 390, height: 844 },
				},
			});
			expect(await run(["status"])).toMatchObject({
				ok: true,
				data: {
					recording: true,
					interrupted: false,
					elapsedSeconds: expect.any(Number),
				},
			});
			const result = await run(["stop", ...args]);
			expect(await run(["status"])).toMatchObject({
				ok: true,
				data: { recording: false, interrupted: false },
			});
			const path = args.length
				? out
				: join(directory, readdirSync(directory)[0] ?? "");
			expect(result).toEqual({
				ok: true,
				format: "json",
				data: {
					path,
					size: undefined,
					sizeBytes: Bun.file(path).size,
					elapsedSeconds: expect.any(Number),
				},
				attachments: [{ name: "Video", path, contentType: "video/webm" }],
			});
			expect(await Bun.file(path).text()).toBe("fake-video-data");
		}
	});

	test("shares finalization between the recorded Page and session shutdown", async () => {
		const { page, finish } = mockPage();
		const { video, run } = setup();
		await run(["start"], page);
		await video.finish(mockPage().page);
		expect(finish).not.toHaveBeenCalled();
		const [first, second] = await Promise.all([
			video.finish(page),
			video.finish(),
		]);
		expect(first).toEqual(second);
		expect(first?.path).toMatch(/video-.+[.]webm$/);
		expect(finish).toHaveBeenCalledTimes(1);
		expect(await video.finish()).toBeUndefined();
		expect(readdirSync(directory)).toEqual([basename(first?.path ?? "")]);
	});

	test("preserves the recording when the output directory can't be created", async () => {
		const { page, finish } = mockPage();
		const { run } = setup();
		const old = createOldVideo();
		await run(["start"], page);
		expect((await run(["stop", "--out", join(old, "output.webm")])).ok).toBe(
			false,
		);
		expect(finish).not.toHaveBeenCalled();
		expect((await run(["stop"])).ok).toBe(true);
	});

	test("reports missing output instead of reusing a file at --out", async () => {
		const { page } = mockPage({ noOutput: true });
		const { run } = setup(undefined, true);
		const old = createOldVideo();
		await run(["start"], page);
		const result = await run(["stop", "--out", old]);
		expect(result).toMatchObject({
			ok: false,
			error: expect.stringContaining("did not produce a video file"),
		});
		expect(result).not.toHaveProperty("attachments");
		expect(await Bun.file(old).text()).toBe("old-video");
	});

	test("clears an interrupted recording when Chrome closes its Page", async () => {
		const { page, finish } = mockPage();
		const { video, run } = setup();
		await run(["start"], page);
		await video.interrupt(page);
		expect(await run(["status"])).toMatchObject({
			ok: true,
			data: expect.stringContaining("interrupted"),
		});
		expect((await run(["stop"])).ok).toBe(false);
		expect(finish).not.toHaveBeenCalled();
		expect((await run(["start"], mockPage().page)).ok).toBe(true);
		await video.finish();
	});

	test("reads status, lists recordings and previews cleanup with zero tabs", async () => {
		const { run, withPage, withContext } = setup();
		const old = createOldVideo();
		expect(await run(["status"])).toMatchObject({
			ok: true,
			data: "No video recording active.",
		});
		expect(await run(["list"])).toMatchObject({
			ok: true,
			data: expect.stringContaining("old-video.webm"),
		});
		expect(
			await run(["clean", "--older-than", "1h", "--dry-run"]),
		).toMatchObject({
			ok: true,
			data: expect.stringContaining("Would delete 1 video"),
		});
		expect(existsSync(old)).toBe(true);
		expect(withPage).not.toHaveBeenCalled();
		expect(withContext).not.toHaveBeenCalled();
	});

	test("validates --fps before selecting a page", async () => {
		expect(parseVideoFps("1")).toBe(1);
		expect(parseVideoFps("6")).toBe(6);
		expect(parseVideoFps("60")).toBe(60);
		for (const bad of ["0", "-1", "61", "6.5", "abc", ""]) {
			expect(parseVideoFps(bad)).toBeUndefined();
		}
		const { run, withPage } = setup();
		for (const fps of ["0", "61", "6.5", "abc", ""]) {
			expect(await run(["start", "--fps", fps])).toMatchObject({
				ok: false,
				error: expect.stringContaining("1 and 60"),
			});
		}
		expect(withPage).not.toHaveBeenCalled();
	});

	test("plain WebM recording never installs a cursor or requires ffmpeg", async () => {
		process.env.BOATHOOK_FFMPEG = "";
		const mockObj = mockPage();
		const { run } = setup(undefined, true);
		const out = join(directory, "plain.webm");
		expect((await run(["start"], mockObj.page)).ok).toBe(true);
		expect(mockObj.exposeBinding).not.toHaveBeenCalled();
		expect(mockObj.frame.evaluate).not.toHaveBeenCalled();
		expect(mockObj.addInitScript).not.toHaveBeenCalled();
		expect(await run(["stop", "--out", out])).toMatchObject({
			ok: true,
			attachments: [{ name: "Video", path: out, contentType: "video/webm" }],
		});
	});

	test("uses native capture for --cursor and --fps even when MP4 is unavailable", async () => {
		process.env.BOATHOOK_FFMPEG = join(directory, "no-such-executable");
		const { run } = setup(undefined, true);
		const obj = mockPage();
		expect(
			await run(["start", "--fps", "6", "--cursor"], obj.page),
		).toMatchObject({
			ok: true,
			data: { recording: true, fps: 6, cursor: true },
		});
		expect(obj.screencast.start).toHaveBeenCalledWith(
			expect.objectContaining({ fps: 6 }),
		);
		expect(obj.addInitScript).toHaveBeenCalledTimes(1);
		expect(
			await run(["stop", "--out", join(directory, "blocked.mp4")]),
		).toMatchObject({
			ok: false,
			error: expect.stringContaining("ffmpeg"),
		});
		expect(obj.finish).not.toHaveBeenCalled();
		expect(obj.removeInit).not.toHaveBeenCalled();
		const fallback = join(directory, "saved.webm");
		expect((await run(["stop", "--out", fallback])).ok).toBe(true);
		expect(obj.removeInit).toHaveBeenCalledTimes(1);
		expect(await Bun.file(fallback).text()).toBe("fake-video-data");
	});

	test("failed or empty MP4 exports preserve the existing output and surface the raw WebM", async () => {
		const { run } = setup(undefined, true);
		const out = join(directory, "existing.mp4");
		writeFileSync(out, "old video");
		for (const encoder of ["/usr/bin/false", "/usr/bin/true"]) {
			process.env.BOATHOOK_FFMPEG = encoder;
			const { page, finish } = mockPage();
			expect((await run(["start"], page)).ok).toBe(true);
			const result = await run(["stop", "--out", out]);
			expect(result.ok).toBe(false);
			const raw = result.attachments?.[0];
			expect(raw?.contentType).toBe("video/webm");
			expect(result).toMatchObject({
				error: expect.stringContaining(raw?.path ?? ""),
			});
			expect(readFileSync(raw?.path ?? "", "utf8")).toBe("fake-video-data");
			expect(readFileSync(out, "utf8")).toBe("old video");
			expect(await run(["list"])).toMatchObject({
				data: expect.arrayContaining([
					expect.objectContaining({ path: raw?.path }),
				]),
			});
			expect(finish).toHaveBeenCalledTimes(1);
			expect(await run(["status"])).toMatchObject({
				data: { recording: false },
			});
		}
		expect(readdirSync(directory).filter((f) => f.startsWith("."))).toEqual([]);
	});

	test("cancelling a running encoder releases the recording and keeps the source", async () => {
		const encoder = join(directory, "encoder");
		const ready = join(directory, "ready");
		writeFileSync(
			encoder,
			`#!/bin/sh\necho $$ > "${ready}"\nexec /bin/sleep 10\n`,
			{ mode: 0o700 },
		);
		process.env.BOATHOOK_FFMPEG = encoder;
		const controller = new AbortController();
		try {
			const { video } = setup();
			const out = join(directory, "aborted.mp4");
			await video.start(mockPage().page);
			const stopping = stopVideo(video, out, true, controller.signal);
			await expect.poll(() => existsSync(ready), { timeout: 1500 }).toBe(true);
			const pid = Number(readFileSync(ready, "utf8"));
			expect(pid).toBeGreaterThan(1);
			expect(process.kill(pid, 0)).toBe(true);
			controller.abort();
			const result = await stopping;
			expect(result.ok).toBe(false);
			expect(result.attachments?.[0]?.contentType).toBe("video/webm");
			expect(existsSync(out)).toBe(false);
			expect(() => process.kill(pid, 0)).toThrow();
			expect(readdirSync(directory).filter((f) => f.startsWith("."))).toEqual(
				[],
			);
		} finally {
			controller.abort();
		}
	});

	test("lists and cleans both .webm and .mp4 video artifacts", async () => {
		const { run } = setup();
		const oldWebm = createOldVideo();
		const oldMp4 = join(directory, "old-video.mp4");
		writeFileSync(oldMp4, "old-mp4");
		const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
		utimesSync(oldMp4, old, old);

		const listRes = (await run(["list"])) as { ok: boolean; data: string };
		expect(listRes.ok).toBe(true);
		expect(listRes.data).toContain("old-video.webm");
		expect(listRes.data).toContain("old-video.mp4");
		expect(
			await run(["clean", "--older-than", "1h", "--dry-run"]),
		).toMatchObject({
			ok: true,
			data: expect.stringContaining("Would delete 2 videos"),
		});
		expect(existsSync(oldWebm)).toBe(true);
		expect(existsSync(oldMp4)).toBe(true);
	});

	test.each([
		"capture",
		"binding",
		"init",
		"frame",
	])("releases late %s handles after cancelling start", async (step) => {
		process.env.BOATHOOK_FFMPEG = "/usr/bin/false";
		const controller = new AbortController();
		const obj = mockPage({
			onReturn: (name) => {
				if (name === step) controller.abort();
			},
		});
		const context = {} as BrowserContext;
		const raw = Object.assign(obj.page, { context: () => context });
		const ops = new BrowserOperations(context);
		const video = createVideoState({
			directory,
			lifecycle: (run) => ops.lifecycle(context, run),
		});
		const task = ops.run(raw, { signal: controller.signal }, (signal) =>
			video.start(ops.expose(raw), undefined, { cursor: true, signal }),
		);
		await expect(task).rejects.toThrow();
		expect(obj.finish).toHaveBeenCalledTimes(1);
		expect(obj.removeBinding).toHaveBeenCalledTimes(step === "capture" ? 0 : 1);
		expect(obj.removeInit).toHaveBeenCalledTimes(
			step === "init" || step === "frame" ? 1 : 0,
		);
		if (step === "frame") expect(obj.frame.evaluate).toHaveBeenCalledTimes(2);
		expect(readdirSync(directory)).toEqual([]);
		expect(await video.finish()).toBeUndefined();
	});

	test("rolls back partial cursor installation and cleans up on interruption", async () => {
		const { run, video } = setup();
		const { page, addInitScript, frame, removeInit, removeBinding, finish } =
			mockPage();
		addInitScript.mockRejectedValueOnce(new Error("init failed"));
		expect(await run(["start", "--cursor"], page)).toMatchObject({
			ok: false,
			error: expect.stringContaining("init failed"),
		});
		expect(finish).toHaveBeenCalledTimes(1);
		expect(removeInit).not.toHaveBeenCalled();
		frame.evaluate.mockRejectedValueOnce(new Error("activation failed"));
		expect(await run(["start", "--cursor"], page)).toMatchObject({
			ok: false,
			error: expect.stringContaining("activation failed"),
		});
		expect(finish).toHaveBeenCalledTimes(2);
		expect(removeInit).toHaveBeenCalledTimes(1);
		expect(frame.evaluate).toHaveBeenCalledTimes(2);
		expect(readdirSync(directory)).toEqual([]);
		expect((await run(["start", "--cursor"], page)).ok).toBe(true);
		await video.interrupt(page);
		expect(removeInit).toHaveBeenCalledTimes(2);
		expect(frame.evaluate).toHaveBeenCalledTimes(4);
		expect(removeBinding).toHaveBeenCalledTimes(3);
	});
});

const ffmpeg = resolveFfmpeg();
function encode(...args: string[]) {
	if (!ffmpeg) throw new Error("missing ffmpeg");
	const result = spawnSync(ffmpeg, ["-v", "error", ...args]);
	expect(result.stderr.toString()).toBe("");
	expect(result.status).toBe(0);
	return result.stdout;
}
function source(size = "160x120") {
	const path = join(directory, "source.webm");
	encode(
		"-f",
		"lavfi",
		"-i",
		`color=c=white:s=${size}:d=1:r=6,format=yuv444p`,
		"-c:v",
		"libvpx-vp9",
		path,
	);
	return readFileSync(path);
}

describe.skipIf(!ffmpeg)("video encoding", () => {
	test("BrowserOperations keeps the overlay until a later command stops recording and exports MP4", async () => {
		const context = {} as BrowserContext;
		const obj = mockPage({ bytes: source() });
		const raw = Object.assign(obj.page, { context: () => context });
		const ops = new BrowserOperations(context);
		const bound = ops.expose(raw);
		const state = createVideoState({
			directory,
			lifecycle: (run) => ops.lifecycle(context, run),
		});
		await ops.run(raw, undefined, () =>
			state.start(
				bound,
				{ width: 160, height: 120 },
				{
					cursor: true,
					fps: 6,
				},
			),
		);
		expect(obj.removeInit).not.toHaveBeenCalled();
		const out = join(directory, "cursor.mp4");
		const saved = await ops.run(context, undefined, () =>
			stopVideo(state, out, true),
		);
		expect(saved).toMatchObject({
			ok: true,
			format: "json",
			data: {
				path: out,
				size: { width: 160, height: 120 },
				sizeBytes: expect.any(Number),
			},
			attachments: [{ name: "Video", path: out, contentType: "video/mp4" }],
		});
		expect(obj.removeInit).toHaveBeenCalledTimes(1);
		expect(await videoDimensions(Bun.file(out), "avc")).toEqual({
			width: 160,
			height: 120,
		});
		const probe = Bun.which("ffprobe");
		if (probe) {
			const info = spawnSync(
				probe,
				[
					"-v",
					"error",
					"-show_entries",
					"stream=codec_name,pix_fmt,avg_frame_rate",
					"-of",
					"json",
					out,
				],
				{ encoding: "utf8" },
			);
			expect(info.status).toBe(0);
			expect(JSON.parse(info.stdout).streams[0]).toMatchObject({
				codec_name: "h264",
				pix_fmt: "yuv420p",
				avg_frame_rate: "6/1",
			});
		}
	});
	test("WebM is an unchanged copy of the VP9 capture with and without a cursor", async () => {
		const { run } = setup(undefined, true);
		const bytes = source();
		process.env.BOATHOOK_FFMPEG = "/usr/bin/false";
		for (const cursor of [true, false]) {
			const obj = mockPage({ bytes });
			const args = ["start", "--size", "160x120", "--fps", "6"];
			if (cursor) args.push("--cursor");
			expect((await run(args, obj.page)).ok).toBe(true);
			expect(obj.addInitScript).toHaveBeenCalledTimes(cursor ? 1 : 0);
			const path = join(directory, `cursor-${cursor}.webm`);
			expect(await run(["stop", "--out", path])).toMatchObject({
				ok: true,
				data: { size: { width: 160, height: 120 } },
				attachments: [{ name: "Video", path, contentType: "video/webm" }],
			});
			expect(readFileSync(path).equals(bytes)).toBe(true);
			expect(await videoDimensions(Bun.file(path), "vp9")).toEqual({
				width: 160,
				height: 120,
			});
		}
	});
	test("pads an odd-sized source for H.264 and reports the encoded track dimensions", async () => {
		const { run } = setup(undefined, true);
		const obj = mockPage({ bytes: source("161x121") });
		const path = join(directory, "odd.mp4");
		expect((await run(["start", "--size", "161x121"], obj.page)).ok).toBe(true);
		expect(await run(["stop", "--out", path])).toMatchObject({
			ok: true,
			data: { size: { width: 162, height: 122 } },
			attachments: [{ name: "Video", path, contentType: "video/mp4" }],
		});
	});

	test("writes a long timeline and escaped title to MP4 matching the JSON receipt", async () => {
		const obj = mockPage({ bytes: source() });
		const { video, run } = setup(undefined, true);
		const title = '示例 #1; x=y \\ "case"\r\n第二行\\';
		await video.start(obj.page, undefined, { title });
		obj.emitLoad();
		const step = "中文 #;=\\".repeat(20);
		const event = completed("click", performance.now());
		for (let i = 0; i < 4800; i++)
			video.bindAction({ target: obj.page, step: step + String(i) })?.(event);
		const out = join(directory, "long.mp4");
		const result = await run(["stop", "--out", out]);
		expect(result.ok).toBe(true);
		if (!result.ok) throw new Error(result.error);
		const { actions, actionTimestamps } = result.data as {
			actions: { at: number; t: number; kind: string; label: string }[];
			actionTimestamps: number[];
		};
		expect(actions).toHaveLength(4801);
		expect(actions[0]).toMatchObject({ kind: "nav", label: "navigate" });
		expect(actions[4800]?.label).toBe(`${step}4799`);
		expect(actionTimestamps).toHaveLength(1);
		expect(obj.off).toHaveBeenCalledTimes(1);
		const probe = Bun.which("ffprobe");
		if (!probe) return;
		const info = spawnSync(
			probe,
			[
				"-v",
				"error",
				"-show_entries",
				"format_tags=title,boathook_actions",
				"-of",
				"json",
				out,
			],
			{ encoding: "utf8", maxBuffer: 10_000_000 },
		);
		expect(info.status).toBe(0);
		const tags = JSON.parse(info.stdout).format.tags;
		expect(tags.title).toBe(title);
		expect(JSON.parse(tags.boathook_actions)).toEqual({
			v: 2,
			title,
			t: actionTimestamps,
			actions: actions.map(({ at, t, kind: k, label: l }) => ({ at, t, k, l })),
		});
	});
});

const completed = (
	cmd: string,
	startedAt: number,
	completedAt = startedAt,
) => ({
	cmd,
	traceId: "test",
	startedAt,
	completedAt,
});

describe("video timeline", () => {
	test("automatic hints can merge and expire without evicting steps or markers", () => {
		const timeline = new RecordingTimeline();
		const start = performance.now();
		timeline.confirm(completed("click", start), "Open");
		timeline.mark("Checked");
		for (let i = 0; i < 4100; i++) {
			const at = start + i * 1000;
			timeline.confirm(completed("click", at));
			timeline.confirm(completed("click", at + 20));
		}
		const { actions } = timeline.snapshot(4100);
		expect(actions).toHaveLength(4098);
		expect(actions.slice(0, 2)).toMatchObject([
			{ kind: "step", label: "Open" },
			{ kind: "mark", label: "Checked" },
		]);
		expect(actions[2]?.at).toBeGreaterThanOrEqual(4);
		expect(actions[3]?.at).toBeCloseTo((actions[2]?.at ?? 0) + 1);
	});

	test("titles and markers reject empty or NUL text and keep internal spacing", async () => {
		const { run } = setup(undefined, true);
		const { page } = mockPage();
		for (const text of ["   ", "before\0after"]) {
			expect((await run(["start", "--title", text], page)).ok).toBe(false);
		}
		const label = "分组  A\n下一步";
		expect((await run(["start", "--title", ` ${label} `], page)).ok).toBe(true);
		for (const text of ["   ", "before\0after"]) {
			expect((await run(["mark", text])).ok).toBe(false);
		}
		expect(await run(["mark", ` ${label} `])).toMatchObject({
			ok: true,
			data: { label },
		});
		expect(await run(["stop"])).toMatchObject({
			ok: true,
			data: { title: label, actions: [{ kind: "mark", label }] },
		});
	});

	test("keeps rapid repeated steps and marks independent of the suggested frames", async () => {
		const clock = spyOn(performance, "now").mockReturnValue(1000);
		try {
			const { video, run } = setup(undefined, true);
			const { page } = mockPage();
			await video.start(page);
			video.bindAction({ target: page, step: "Open" })?.(
				completed("click", 1010, 1050),
			);
			video.bindAction({ target: page, step: "Close" })?.(
				completed("click", 1080, 1100),
			);
			clock.mockReturnValue(1140);
			for (let i = 0; i < 2; i++) {
				expect(await run(["mark", "Checked"])).toMatchObject({
					ok: true,
					data: { t: 0.14, label: "Checked" },
				});
			}
			video.bindAction({ target: "session", step: "Save" })?.(
				completed("plugin", 2200, 3100),
			);
			clock.mockReturnValue(5000);
			expect(await run(["stop"])).toMatchObject({
				ok: true,
				data: {
					actions: [
						{ at: 0.01, t: 0.3, kind: "step", label: "Open" },
						{ at: 0.08, t: 0.35, kind: "step", label: "Close" },
						{ at: 0.14, t: 0.24, kind: "mark", label: "Checked" },
						{ at: 0.14, t: 0.24, kind: "mark", label: "Checked" },
						{ at: 1.2, t: 2.35, kind: "step", label: "Save" },
					],
					actionTimestamps: [0.35, 2.35],
				},
			});
		} finally {
			clock.mockRestore();
		}
	});

	test("only activation and change on the recorded page produce automatic hints", async () => {
		const { video, run } = setup(undefined, true);
		const { page: target } = mockPage();
		await video.start(target);
		for (const effect of ["read", "wait", "invalidate", undefined] as const)
			expect(video.bindAction({ target, effect })).toBeUndefined();
		expect(
			video.bindAction({ target: "session", effect: "change" }),
		).toBeUndefined();
		expect(
			video.bindAction({ target: mockPage().page, effect: "activate" }),
		).toBeUndefined();
		const at = performance.now();
		video.bindAction({ target, effect: "activate" })?.(completed("click", at));
		video.bindAction({ target, effect: "change" })?.(completed("fill", at));
		video.bindAction({ target, effect: "wait", step: "Ready" })?.(
			completed("wait", at + 1),
		);
		expect(await run(["stop"])).toMatchObject({
			ok: true,
			data: {
				actions: [
					{ kind: "cmd", label: "click" },
					{ kind: "cmd", label: "fill" },
					{ kind: "step", label: "Ready" },
				],
			},
		});
	});

	test("only accepts the bound recording until stop, even when the same page records again", async () => {
		const { video, run } = setup(undefined, true);
		const { page, emitLoad } = mockPage();
		const event = completed("click", performance.now());
		expect(video.bindAction({ target: page, step: "before" })).toBeUndefined();
		await video.start(page, undefined, { title: "first" });
		expect(
			video.bindAction({ target: mockPage().page, step: "other" }),
		).toBeUndefined();
		const late = video.bindAction({ target: page, step: "late" });
		expect(late).toBeDefined();
		const stopping = video.finish(page);
		late?.(event);
		emitLoad();
		expect(video.markAction("too late")).toBeUndefined();
		expect(
			video.bindAction({ target: page, step: "stopping" }),
		).toBeUndefined();
		expect(await stopping).toMatchObject({
			timeline: { actions: [], actionTimestamps: [] },
		});
		await video.start(page, undefined, { title: "second" });
		late?.(event);
		expect(await run(["stop"])).toMatchObject({
			ok: true,
			data: { title: "second", actions: [], actionTimestamps: [] },
		});
	});

	test("reports a lost step without throwing to its caller and resets on the next recording", async () => {
		const { video, run } = setup(undefined, true);
		const { page } = mockPage();
		await video.start(page);
		const sink = video.bindAction({ target: page, step: "test" });
		sink?.({
			...completed("click", 0),
			get completedAt(): number {
				throw new Error("sink failed");
			},
		});
		expect(await run(["stop"])).toMatchObject({
			ok: true,
			data: { timelineIncomplete: true },
		});
		await video.start(page);
		video.bindAction({ target: page, effect: "activate" })?.(
			completed("click", performance.now()),
		);
		const result = await run(["stop"]);
		expect(result.ok).toBe(true);
		expect(result).not.toHaveProperty("data.timelineIncomplete");
		expect(result).not.toHaveProperty("data.actions");
		expect(result).not.toHaveProperty("data.actionTimestamps");
	});

	test("resumes accepting steps after an MP4 preflight failure", async () => {
		const { video, run } = setup(undefined, true);
		const { page } = mockPage();
		await video.start(page);
		process.env.BOATHOOK_FFMPEG = "";
		expect(
			(await run(["stop", "--out", join(directory, "preflight.mp4")])).ok,
		).toBe(false);
		video.bindAction({ target: page, step: "saved" })?.(
			completed("plugin", performance.now()),
		);
		expect(await run(["stop"])).toMatchObject({
			ok: true,
			data: { actions: [expect.objectContaining({ label: "saved" })] },
		});
	});

	test("a closed page rejecting listener cleanup cannot lose the saved WebM", async () => {
		const { video, run } = setup(undefined, true);
		const obj = mockPage();
		obj.off.mockImplementationOnce(() => {
			throw new Error("page closed");
		});
		await video.start(obj.page);
		obj.emitLoad();
		const out = join(directory, "saved.webm");
		expect(await run(["stop", "--out", out])).toMatchObject({
			ok: true,
			data: { path: out },
		});
		expect(await Bun.file(out).text()).toBe("fake-video-data");
		expect(obj.off).toHaveBeenCalledTimes(1);
	});
});
