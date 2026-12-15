import { describe, expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright";
import { PageDownloads } from "../packages/core/src/browser/downloads.ts";
import {
	commandCall,
	commandOperands,
} from "../packages/core/src/commands/call.ts";
import type { PageInvocation } from "../packages/core/src/commands/definitions/definition.ts";
import { handleDownload } from "../packages/core/src/commands/download.ts";
import { prepareCommandArgs } from "../packages/core/src/commands/prepare.ts";

function fixture() {
	const page = new EventEmitter();
	const downloads = new PageDownloads(page as unknown as Page);
	const emit = (url: string, props = {}) =>
		page.emit("download", { url: () => url, ...props });
	const cancel = new AbortController();
	const ctx = {
		activeTabState: { downloads },
		request: { json: true, timeout: 500 },
		signal: cancel.signal,
	} as unknown as PageInvocation;
	return { page, downloads, emit, cancel, ctx };
}

describe("page download receipts", () => {
	test("new downloads can be matched without consuming older or concurrent files", async () => {
		const { downloads, emit, cancel } = fixture();
		emit("one");
		const cursor = downloads.cursor;
		const action = downloads.take(
			cancel.signal,
			cursor,
			(url) => url === "two",
		);
		emit("other");
		emit("two");
		expect((await action).url()).toBe("two");
		expect((await downloads.take(cancel.signal)).url()).toBe("one");
		expect((await downloads.take(cancel.signal)).url()).toBe("other");
		const empty = downloads.take(cancel.signal);
		cancel.abort();
		await expect(empty).rejects.toThrow();
	});
	test("trusted click advances past files received while the locator was blocked", async () => {
		const { downloads, emit, cancel } = fixture();
		const start = downloads.cursor;
		emit("late");
		downloads.clicked();
		emit("fresh");
		expect(
			(await downloads.take(cancel.signal, downloads.afterClick(start))).url(),
		).toBe("fresh");
		expect((await downloads.take(cancel.signal)).url()).toBe("late");
	});
	test("bounds retained files, closes waiters and releases the listener", async () => {
		const { downloads, emit, page, cancel } = fixture();
		for (let n = 0; n < 34; n++) emit(String(n));
		expect((await downloads.take(cancel.signal)).url()).toBe("2");
		const next = downloads.take(cancel.signal, downloads.cursor);
		downloads.dispose();
		await expect(next).rejects.toThrow(/closed/);
		expect(page.listenerCount("download")).toBe(0);
		await expect(downloads.take(cancel.signal)).rejects.toThrow(/closed/);
	});
	test("aborting a transfer cancels only the claimed file", async () => {
		const { emit, ctx, cancel, downloads } = fixture();
		const start = Promise.withResolvers<void>();
		const end = Promise.withResolvers<string>();
		const stop = mock(async () => end.resolve("cancelled"));
		emit("slow", {
			failure: () => {
				start.resolve();
				return end.promise;
			},
			cancel: stop,
		});
		emit("next");
		const pending = handleDownload(ctx, {}, "");
		await start.promise;
		cancel.abort();
		expect(await pending).toMatchObject({ code: "WAIT_CANCELLED" });
		expect(stop).toHaveBeenCalledTimes(1);
		expect((await downloads.take(new AbortController().signal)).url()).toBe(
			"next",
		);
	});
	test("failure consumes a receipt, invalid bounds leave it unclaimed", async () => {
		const { emit, ctx } = fixture();
		emit("bad", { failure: async () => "network error" });
		expect(
			await handleDownload(
				ctx,
				{ expectMinSize: "5", expectMaxSize: "2" },
				"x",
			),
		).toMatchObject({ code: "INVALID_ARGUMENTS" });
		await expect(handleDownload(ctx, {}, "")).rejects.toThrow("network error");
	});
	test("MIME and both size bounds precede atomic publication", async () => {
		const { emit, ctx } = fixture();
		const dir = await mkdtemp(join(tmpdir(), "bh-dl-"));
		try {
			const path = join(dir, "source"),
				out = join(dir, "result");
			await writeFile(path, "alpha");
			await writeFile(out, "old");
			const offer = () =>
				emit("https://example.org/file", {
					failure: async () => null,
					path: async () => path,
					suggestedFilename: () => "file.PDF",
				});
			for (const checks of [
				{ expectType: "text/plain" },
				{ expectMinSize: "6" },
				{ expectMaxSize: "4" },
			]) {
				offer();
				await expect(handleDownload(ctx, checks, out)).rejects.toThrow();
				expect(await readFile(out, "utf8")).toBe("old");
			}
			offer();
			expect(
				await handleDownload(
					ctx,
					{
						expectType: "application/pdf",
						expectMinSize: "5",
						expectMaxSize: "5",
					},
					out,
				),
			).toMatchObject({
				ok: true,
				data: {
					size: 5,
					mimeType: "application/pdf",
					filename: "file.PDF",
					path: out,
				},
			});
			expect(await readFile(out, "utf8")).toBe("alpha");
			expect((await readdir(dir)).sort()).toEqual(["result", "source"]);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});

test("download paths are relative to the caller, omitted paths stay empty", async () => {
	for (const [argv, expected] of [
		[
			["wait", "--download"],
			["--download", ""],
		],
		[
			["wait", "--download", "x.txt"],
			["--download", "/work/x.txt"],
		],
		[
			["download", "#b", "x.txt"],
			["#b", "/work/x.txt"],
		],
	] as [string[], string[]][]) {
		const { cmd, args } = commandOperands(commandCall(argv));
		expect(await prepareCommandArgs(cmd, args, "/work")).toEqual(expected);
	}
	expect(() => commandCall(["download", "wait", "--out", "a.txt"])).toThrow();
	expect(() => commandCall(["wait", "--url"])).toThrow();
});
