import { afterEach, describe, expect, mock, test } from "bun:test";
import {
	existsSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	cleanArtifactFiles,
	TRACE_ARTIFACT_KIND,
} from "../../packages/core/src/artifacts/store.ts";
import { selectBuiltinCommand } from "../../packages/core/src/commands/catalog.ts";
import { traceStatus } from "../../packages/core/src/commands/queries.ts";
import {
	createTraceRecorder,
	listTraces,
	viewTrace,
} from "../../packages/core/src/commands/trace.ts";
import { durationMs } from "../../packages/core/src/runtime/duration.ts";

const fixtures: string[] = [];
function fixtureDirectory(): string {
	const dir = mkdtempSync(join(tmpdir(), "boathook-trace-"));
	fixtures.push(dir);
	return dir;
}
afterEach(() => {
	for (const dir of fixtures.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

function recordingStatus(recorder: ReturnType<typeof createTraceRecorder>) {
	return traceStatus({ traceStartedAt: recorder.startedAt });
}

describe("trace command routing", () => {
	test("reports usage for missing or unknown subcommands", () => {
		for (const args of [[], ["foobar"]]) {
			const result = selectBuiltinCommand("trace", args);
			expect(result?.failure?.error).toContain("trace view");
		}
		expect(selectBuiltinCommand("trace", ["foobar"])?.failure?.error).toContain(
			"Unknown trace subcommand",
		);
	});

	test("selects a published-state query for status", () => {
		expect(selectBuiltinCommand("trace", ["status"])?.definition?.scope).toBe(
			"query",
		);
	});
});

describe("trace recorder", () => {
	test("publishes recording state only after the browser confirms each change", async () => {
		const started = Promise.withResolvers<void>();
		const stopped = Promise.withResolvers<void>();
		const dir = fixtureDirectory();
		const recorder = createTraceRecorder({ tracesDir: dir });
		const tracing = {
			start: mock(() => started.promise),
			stop: mock(async ({ path }: { path?: string }) => {
				await stopped.promise;
				if (!path) throw new Error("Missing trace output path");
				writeFileSync(path, "trace");
			}),
		};
		const starting = recorder.start(tracing, { screenshots: true });
		expect(recordingStatus(recorder)).toMatchObject({
			data: "No trace recording active.",
		});
		started.resolve();
		expect(await starting).toMatchObject({ ok: true });
		expect(tracing.start).toHaveBeenCalledWith({
			screenshots: true,
			snapshots: false,
		});
		const stopping = recorder.stop(tracing, join(dir, "result.zip"));
		expect(recordingStatus(recorder)).toMatchObject({
			data: expect.stringContaining("Trace recording in progress"),
		});
		stopped.resolve();
		expect(await stopping).toMatchObject({
			ok: true,
			data: expect.stringContaining("boathook --session NAME trace view"),
			attachments: [
				{
					name: "Trace",
					path: join(dir, "result.zip"),
					contentType: "application/zip",
				},
			],
		});
		expect(recordingStatus(recorder)).toMatchObject({
			data: "No trace recording active.",
		});
	});

	test("keeps the published state when a trace change fails", async () => {
		const recorder = createTraceRecorder({ tracesDir: fixtureDirectory() });
		const fail = async () => {
			throw new Error("trace operation failed");
		};
		expect(await recorder.start({ start: fail }, {})).toMatchObject({
			ok: false,
		});
		expect(recorder.startedAt).toBeUndefined();
		await recorder.start({ start: async () => {} }, {});
		expect(await recorder.stop({ stop: fail })).toMatchObject({ ok: false });
		expect(recorder.startedAt).toBeDefined();
	});

	test("applies retention after saving a trace", async () => {
		const tracesDir = fixtureDirectory();
		const oldPath = join(tracesDir, "old.zip");
		writeFileSync(oldPath, "old-trace");
		const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000);
		utimesSync(oldPath, oldTime, oldTime);
		const outPath = join(tracesDir, "new.zip");
		const recorder = createTraceRecorder({ tracesDir, retention: "1h" });
		await recorder.start({ start: async () => {} }, {});
		const result = await recorder.stop(
			{
				stop: async ({ path }) => {
					if (!path) throw new Error("Missing trace output path");
					writeFileSync(path, "new-trace");
				},
			},
			outPath,
		);
		expect(result.ok).toBe(true);
		expect(existsSync(outPath)).toBe(true);
		expect(existsSync(oldPath)).toBe(false);
	});
});

describe("saved traces", () => {
	test("lists ZIP files and can dry-run cleanup of old traces", () => {
		const tracesDir = fixtureDirectory();
		expect(listTraces(tracesDir)).toEqual({
			ok: true,
			data: "No traces found.",
		});
		const oldPath = join(tracesDir, "old-trace.zip");
		const newPath = join(tracesDir, "new-trace.zip");
		writeFileSync(oldPath, "old-trace");
		writeFileSync(newPath, "new-trace");
		writeFileSync(join(tracesDir, "note.txt"), "ignore");
		symlinkSync("loop.zip", join(tracesDir, "loop.zip"));
		const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000);
		utimesSync(oldPath, oldTime, oldTime);
		expect(listTraces(tracesDir)).toMatchObject({
			data: expect.stringMatching(
				/2 trace\(s\):\nnew-trace\.zip.*\nold-trace\.zip/,
			),
		});
		expect(
			cleanArtifactFiles({
				dir: tracesDir,
				kind: TRACE_ARTIFACT_KIND,
				olderThan: durationMs.parse("1h"),
				dryRun: true,
			}),
		).toMatchObject({ data: expect.stringContaining("Would delete 1 trace") });
		expect(existsSync(oldPath)).toBe(true);
		expect(existsSync(newPath)).toBe(true);
	});

	test("requires a trace path or a saved trace", async () => {
		const tracesDir = fixtureDirectory();
		expect(await viewTrace({})).toMatchObject({
			ok: false,
			error: expect.stringContaining("Provide a trace file path"),
		});
		expect(
			await viewTrace({ path: join(tracesDir, "missing.zip") }),
		).toMatchObject({
			ok: false,
			error: expect.stringContaining("Trace file not found"),
		});
		expect(await viewTrace({ latest: true }, { tracesDir })).toMatchObject({
			ok: false,
			error: expect.stringContaining("No trace files found"),
		});
	});

	test("opens a saved trace in the viewer with the requested port", async () => {
		const tracesDir = fixtureDirectory();
		const path = join(tracesDir, "recorded.zip");
		writeFileSync(path, "trace");
		const spawn = mock(async (_path: string, _port?: string) => ({
			pid: 12345,
			url: "http://127.0.0.1:9300/",
		}));
		const result = await viewTrace(
			{ latest: true, port: "9300" },
			{ tracesDir, spawn },
		);
		expect(result).toMatchObject({
			ok: true,
			data: expect.stringContaining("http://127.0.0.1:9300/\n(PID: 12345)"),
		});
		expect(spawn).toHaveBeenCalledWith(path, "9300", expect.any(AbortSignal));
		expect(
			await viewTrace(
				{ path },
				{
					spawn: () => {
						throw new Error("spawn failed");
					},
				},
			),
		).toMatchObject({
			ok: false,
			error: expect.stringContaining("Failed to launch trace viewer"),
		});
	});

	test("rejects directories and invalid ports before launching a viewer", async () => {
		const dir = fixtureDirectory();
		const path = join(dir, "recorded.zip");
		writeFileSync(path, "trace");
		const spawn = mock(async () => {
			throw new Error("unexpected launch");
		});
		expect((await viewTrace({ path: dir }, { spawn })).ok).toBe(false);
		for (const port of ["no", "-1", "3.5", "65536"]) {
			expect(await viewTrace({ path, port }, { spawn })).toMatchObject({
				ok: false,
				error: expect.stringContaining("Port must be an integer"),
			});
		}
		expect(spawn).not.toHaveBeenCalled();
	});
});
