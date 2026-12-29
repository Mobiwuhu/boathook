import {
	afterEach,
	beforeEach,
	describe,
	expect,
	mock,
	setSystemTime,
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
import { resolveFfmpeg } from "../../packages/core/src/artifacts/video-postprocess.ts";
import { webmDimensions } from "../../packages/core/src/artifacts/webm.ts";
import { BrowserOperations } from "../../packages/core/src/browser/operations.ts";
import { artifactsCommands } from "../../packages/core/src/commands/definitions/artifacts.ts";
import {
	createVideoState,
	parseVideoFps,
} from "../../packages/core/src/commands/video.ts";
import { prepareCli } from "../support/commands.ts";

let directory: string;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "boathook-video-test-"));
});

afterEach(() => {
	rmSync(directory, { recursive: true, force: true });
});

function mockPage({
	failStart = false,
	noOutput = false,
	bytes = Buffer.from("fake-video-data"),
	viewport = { width: 390, height: 844 },
} = {}) {
	let output: string;
	let bindingHandler: ((source: unknown, payload: unknown) => void) | undefined;
	const finish = mock(async () => {
		if (noOutput) return;
		mkdirSync(dirname(output), { recursive: true });
		writeFileSync(output, bytes);
	});
	const screencast = {
		start: mock(async ({ path }: { path: string }) => {
			if (failStart) throw new Error("screencast could not start");
			output = path;
			return { dispose: finish };
		}),
	};
	const exposeBinding = mock(
		async (_name: string, fn: (source: unknown, payload: unknown) => void) => {
			bindingHandler = fn;
		},
	);
	const addInitScript = mock(async () => {});
	const evaluate = mock(async (arg?: unknown) => {
		if (typeof arg === "function") return { visual: viewport };
		return { visual: viewport };
	});
	const page = {
		screencast,
		viewportSize: () => ({ width: 1440, height: 900 }),
		isClosed: () => false,
		exposeBinding,
		addInitScript,
		evaluate,
	} as unknown as Page;
	return {
		page,
		screencast,
		finish,
		exposeBinding,
		addInitScript,
		evaluate,
		emitCursor(payload: {
			x: number;
			y: number;
			type: "move" | "down" | "up";
		}) {
			bindingHandler?.({}, payload);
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
						? (
								start: (context: {
									page: Page;
									withPageLifetime: <T>(run: () => T) => Promise<Awaited<T>>;
								}) => unknown,
							) =>
								start({
									page,
									withPageLifetime: async (run) => await run(),
								})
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
		const start = Date.now();
		setSystemTime(start);
		try {
			expect(
				(await run(["start", "--size", "640x480"], mockPage({ bytes }).page))
					.ok,
			).toBe(true);
			setSystemTime(start + 3500);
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
			setSystemTime();
		}
	});
	test("reads VP9 track dimensions in either field order without decoding frames", async () => {
		for (const data of [fields, "b082032054b080ba8201f4"]) {
			expect(await webmDimensions(file(prefix + data))).toEqual({
				width: 800,
				height: 500,
			});
		}
	});
	test("ignores invalid sizes, truncated headers and lookalike payloads", async () => {
		const header = file(prefix + fields);
		for (let i = 0; i < header.size; i++)
			expect(await webmDimensions(header.slice(0, i))).toBeUndefined();
		for (const bytes of [
			prefix + fields.replace("0320", "0000"),
			prefix.replace("e08b", "ec8b") + fields,
			"1853806700",
			`18538067ff1654ae6bff${fields}`,
		])
			expect(await webmDimensions(file(bytes))).toBeUndefined();
	});
});

describe("video commands", () => {
	test("publishes only confirmed recording state across start and stop", async () => {
		const { video, run } = setup();
		const begin = Promise.withResolvers<void>();
		const end = Promise.withResolvers<void>();
		const page = {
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

	test("plain WebM recording never installs cursor tracking or requires ffmpeg", async () => {
		const prevFfmpeg = process.env.BOATHOOK_FFMPEG;
		process.env.BOATHOOK_FFMPEG = "";
		try {
			const mockObj = mockPage();
			const { run } = setup(undefined, true);
			const out = join(directory, "plain.webm");
			expect((await run(["start"], mockObj.page)).ok).toBe(true);
			expect(mockObj.exposeBinding).not.toHaveBeenCalled();
			expect(mockObj.addInitScript).not.toHaveBeenCalled();
			expect(await run(["stop", "--out", out])).toMatchObject({
				ok: true,
				attachments: [{ name: "Video", path: out, contentType: "video/webm" }],
			});
		} finally {
			if (prevFfmpeg === undefined) delete process.env.BOATHOOK_FFMPEG;
			else process.env.BOATHOOK_FFMPEG = prevFfmpeg;
		}
	});

	test("fails fast without ffmpeg for --cursor, --fps, and preserves recording on .mp4 stop", async () => {
		const prevFfmpeg = process.env.BOATHOOK_FFMPEG;
		process.env.BOATHOOK_FFMPEG = "";
		try {
			const { run } = setup();
			const first = mockPage();
			expect(await run(["start", "--cursor"], first.page)).toMatchObject({
				ok: false,
				error: expect.stringContaining("ffmpeg"),
			});
			expect(first.screencast.start).not.toHaveBeenCalled();

			const second = mockPage();
			expect(await run(["start", "--fps", "6"], second.page)).toMatchObject({
				ok: false,
				error: expect.stringContaining("ffmpeg"),
			});
			expect(second.screencast.start).not.toHaveBeenCalled();

			const third = mockPage();
			expect((await run(["start"], third.page)).ok).toBe(true);
			expect(
				await run(["stop", "--out", join(directory, "blocked.mp4")]),
			).toMatchObject({
				ok: false,
				error: expect.stringContaining("ffmpeg"),
			});
			expect(third.finish).not.toHaveBeenCalled();
			const fallback = join(directory, "saved.webm");
			expect((await run(["stop", "--out", fallback])).ok).toBe(true);
			expect(await Bun.file(fallback).text()).toBe("fake-video-data");
		} finally {
			if (prevFfmpeg === undefined) delete process.env.BOATHOOK_FFMPEG;
			else process.env.BOATHOOK_FFMPEG = prevFfmpeg;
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

	test("reuses a single exposeBinding across sequential --cursor recordings on the same page", async () => {
		if (!resolveFfmpeg()) return;
		const mockObj = mockPage();
		const { run } = setup();
		for (let i = 0; i < 2; i++) {
			expect((await run(["start", "--cursor"], mockObj.page)).ok).toBe(true);
			const out = join(directory, `seq-${i}.webm`);
			expect((await run(["stop", "--out", out])).ok).toBe(true);
		}
		expect(mockObj.exposeBinding).toHaveBeenCalledTimes(1);
		expect(mockObj.addInitScript).toHaveBeenCalledTimes(1);
		expect(mockObj.evaluate).toHaveBeenCalledWith(
			expect.any(Function),
			"__boathookRecordPointer",
			{ isolatedContext: false },
		);
	});

	test("keeps cursor exposeBinding active after video start command finishes under BrowserOperations", async () => {
		const ffmpeg = resolveFfmpeg();
		if (!ffmpeg) return;
		const sampleWebm = join(directory, "op-source.webm");
		const gen = spawnSync(ffmpeg, [
			"-y",
			"-f",
			"lavfi",
			"-i",
			"color=c=white:s=160x120:d=0.5:r=6",
			"-c:v",
			"libvpx",
			"-b:v",
			"200k",
			sampleWebm,
		]);
		expect(gen.status).toBe(0);

		const context = {} as BrowserContext;
		const mockObj = mockPage({
			bytes: readFileSync(sampleWebm),
			viewport: { width: 160, height: 120 },
		});
		const rawPage = mockObj.page;
		(rawPage as unknown as { context: () => BrowserContext }).context = () =>
			context;
		const operations = new BrowserOperations(context);
		const exposedPage = operations.expose(rawPage);
		const video = createVideoState({ directory });

		// Simulate video start running inside a scoped BrowserOperations command.
		await operations.run(rawPage, undefined, async () => {
			await video.start(
				exposedPage,
				{ width: 160, height: 120 },
				{
					cursor: true,
					withPageLifetime: (run) => operations.withPageLifetime(rawPage, run),
				},
			);
		});

		// Pointer events arrive AFTER video start has finished.
		mockObj.emitCursor({ x: 80, y: 60, type: "move" });
		mockObj.emitCursor({ x: 80, y: 60, type: "down" });

		const outMp4 = join(directory, "op-cursor.mp4");
		await operations.run(context, undefined, () =>
			video.finish(exposedPage, outMp4),
		);
		const rawRgb = spawnSync(ffmpeg, [
			"-v",
			"error",
			"-i",
			outMp4,
			"-vf",
			"select=eq(n\\,1)",
			"-vframes",
			"1",
			"-f",
			"rawvideo",
			"-pix_fmt",
			"rgb24",
			"pipe:1",
		]);
		expect(rawRgb.status).toBe(0);
		const idx = (60 * 160 + 80) * 3;
		expect(rawRgb.stdout[idx] ?? 0).toBeGreaterThan(200);
		expect(rawRgb.stdout[idx + 1] ?? 0).toBeLessThan(120);
		expect(rawRgb.stdout[idx + 2] ?? 0).toBeLessThan(120);
	});

	test("post-processes --cursor --fps 6 to H.264 MP4 and composites red cursor overlay", async () => {
		const ffmpeg = resolveFfmpeg();
		if (!ffmpeg) return;

		const sampleWebm = join(directory, "sample-source.webm");
		const gen = spawnSync(ffmpeg, [
			"-y",
			"-f",
			"lavfi",
			"-i",
			"color=c=white:s=160x120:d=1:r=10",
			"-c:v",
			"libvpx",
			"-b:v",
			"200k",
			sampleWebm,
		]);
		expect(gen.status).toBe(0);
		const webmBytes = readFileSync(sampleWebm);

		const mockObj = mockPage({
			bytes: webmBytes,
			viewport: { width: 160, height: 120 },
		});
		const { run } = setup(undefined, true);
		expect(
			await run(
				["start", "--size", "160x120", "--fps", "6", "--cursor"],
				mockObj.page,
			),
		).toMatchObject({
			ok: true,
			data: {
				recording: true,
				shared: false,
				size: { width: 160, height: 120 },
				fps: 6,
				cursor: true,
			},
		});
		mockObj.emitCursor({ x: 80, y: 60, type: "move" });
		mockObj.emitCursor({ x: 80, y: 60, type: "down" });
		mockObj.emitCursor({ x: 80, y: 60, type: "up" });

		const outMp4 = join(directory, "cursor-demo.mp4");
		const stopRes = await run(["stop", "--out", outMp4]);
		expect(stopRes).toMatchObject({
			ok: true,
			format: "json",
			data: {
				path: outMp4,
				size: { width: 160, height: 120 },
				sizeBytes: expect.any(Number),
			},
			attachments: [{ name: "Video", path: outMp4, contentType: "video/mp4" }],
		});

		const ffprobe = Bun.which("ffprobe");
		if (ffprobe) {
			const probe = spawnSync(
				ffprobe,
				[
					"-v",
					"error",
					"-select_streams",
					"v:0",
					"-show_entries",
					"stream=codec_name,width,height,r_frame_rate",
					"-of",
					"json",
					outMp4,
				],
				{ encoding: "utf8" },
			);
			expect(probe.status).toBe(0);
			const parsed = JSON.parse(probe.stdout) as {
				streams: Array<{
					codec_name: string;
					width: number;
					height: number;
					r_frame_rate: string;
				}>;
			};
			expect(parsed.streams[0]).toMatchObject({
				codec_name: "h264",
				width: 160,
				height: 120,
				r_frame_rate: "6/1",
			});
		}

		// Verify a frame at (80, 60) has the composited red cursor dot over white.
		const rawRgb = spawnSync(ffmpeg, [
			"-v",
			"error",
			"-i",
			outMp4,
			"-vf",
			"select=eq(n\\,1)",
			"-vframes",
			"1",
			"-f",
			"rawvideo",
			"-pix_fmt",
			"rgb24",
			"pipe:1",
		]);
		expect(rawRgb.status).toBe(0);
		const pixelIdx = (60 * 160 + 80) * 3;
		const r = rawRgb.stdout[pixelIdx] ?? 0;
		const g = rawRgb.stdout[pixelIdx + 1] ?? 0;
		const b = rawRgb.stdout[pixelIdx + 2] ?? 0;
		expect(r).toBeGreaterThan(200);
		expect(g).toBeLessThan(120);
		expect(b).toBeLessThan(120);

		// Also verify --fps 4 to .webm and odd-dimension MP4 safeguard.
		const webmOut = join(directory, "fps4.webm");
		const mockFps = mockPage({
			bytes: webmBytes,
			viewport: { width: 160, height: 120 },
		});
		expect((await run(["start", "--fps", "4"], mockFps.page)).ok).toBe(true);
		expect(await run(["stop", "--out", webmOut])).toMatchObject({
			ok: true,
			attachments: [
				{ name: "Video", path: webmOut, contentType: "video/webm" },
			],
		});

		const oddWebm = join(directory, "odd-source.webm");
		const genOdd = spawnSync(ffmpeg, [
			"-y",
			"-f",
			"lavfi",
			"-i",
			"color=c=black:s=161x121:d=0.5:r=6",
			"-c:v",
			"libvpx",
			"-b:v",
			"200k",
			oddWebm,
		]);
		expect(genOdd.status).toBe(0);
		const mockOdd = mockPage({
			bytes: readFileSync(oddWebm),
			viewport: { width: 161, height: 121 },
		});
		const oddMp4 = join(directory, "odd.mp4");
		expect((await run(["start", "--size", "161x121"], mockOdd.page)).ok).toBe(
			true,
		);
		expect(await run(["stop", "--out", oddMp4])).toMatchObject({
			ok: true,
			data: { size: { width: 160, height: 120 } },
			attachments: [{ name: "Video", path: oddMp4, contentType: "video/mp4" }],
		});
	});
});
