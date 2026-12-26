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
	mkdtempSync,
	readdirSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { Page } from "playwright";
import { webmDimensions } from "../../packages/core/src/artifacts/webm.ts";
import { artifactsCommands } from "../../packages/core/src/commands/definitions/artifacts.ts";
import { createVideoState } from "../../packages/core/src/commands/video.ts";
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
			return { dispose: finish };
		}),
	};
	const page = {
		screencast,
		viewportSize: () => ({ width: 1440, height: 900 }),
		evaluate: async () => ({ visual: { width: 390, height: 844 } }),
	} as unknown as Page;
	return { page, screencast, finish };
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
});
