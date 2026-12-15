import { describe, expect, test } from "bun:test";
import { createOutputStore } from "../packages/core/src/daemon/output.ts";
import {
	jsonResponse,
	markContentText,
} from "../packages/core/src/ipc/result.ts";

const source = {
	kind: "page" as const,
	tabId: "tab1",
	origin: "https://example.com",
	mediaType: "text/plain",
};

describe("output continuation", () => {
	test("continues by Unicode character without splitting a surrogate pair", () => {
		const store = createOutputStore();
		const first = store.limit(
			{ ok: true, data: "A🌿界D", content: [source] },
			true,
			2,
		);
		expect(first).toMatchObject({
			ok: true,
			data: "A🌿",
			output: { characters: 4, start: 0, end: 2, next: { offset: 2 } },
		});
		const token = first.output?.next?.token ?? "";
		const second = store.read(token, 2, 1);
		expect(second).toMatchObject({
			ok: true,
			data: "界",
			content: [source],
			output: { start: 2, end: 3, next: { token, offset: 3 } },
		});
		const last = store.read(token, 3);
		expect(last).toMatchObject({
			ok: true,
			data: "D",
			output: { start: 3, end: 4 },
		});
		expect(last.output?.next).toBeUndefined();
		expect(store.read(token, 9)).toMatchObject({
			ok: false,
			code: "INVALID_OUTPUT_OFFSET",
		});
	});

	test("retains the complete snapshot and its references without sending a partial tree", () => {
		const store = createOutputStore();
		const full = jsonResponse({
			snapshotId: "s-1",
			nodes: [{ ref: "@e1", name: "Sign in" }],
		});
		const receipt = store.limit(full, false, 9);
		expect(receipt).toMatchObject({
			ok: true,
			format: "json",
			data: null,
			output: { atomic: true, start: 0, end: 0 },
		});
		const token = receipt.output?.next?.token ?? "";
		expect(store.read(token, 0)).toEqual(full);
		expect(store.read(token, 1)).toMatchObject({
			ok: false,
			code: "INVALID_OUTPUT_OFFSET",
		});
		expect(store.read(token, 0, 9).output?.next?.token).toBe(token);
		expect(createOutputStore().read(token, 0)).toMatchObject({
			ok: false,
			code: "OUTPUT_NOT_FOUND",
		});
	});

	test("preserves failure code and original diagnostics upon continuation", () => {
		const store = createOutputStore();
		const full = {
			ok: false as const,
			code: "BROWSER_ERROR",
			error: "some browser-specific failure",
			exitCode: 7,
			content: [source],
		};
		const receipt = store.limit(full, false, 1);
		expect(receipt).toMatchObject({
			ok: false,
			code: "BROWSER_ERROR",
			exitCode: 7,
			output: { atomic: true },
		});
		expect(receipt.ok === false && receipt.error).not.toContain(full.error);
		expect(store.read(receipt.output?.next?.token ?? "", 0)).toEqual(full);
	});

	test("evicts old, expired and oversized results", async () => {
		const store = createOutputStore(15);
		const first =
			store.limit({ ok: true, data: "first output" }, true, 1).output?.next
				?.token ?? "";
		for (let i = 0; i < 8; i++)
			store.limit({ ok: true, data: String(i).repeat(4) }, true, 1);
		expect(store.read(first, 0)).toMatchObject({
			ok: false,
			code: "OUTPUT_NOT_FOUND",
		});
		const expired =
			store.limit({ ok: true, data: "expiring" }, true, 1).output?.next
				?.token ?? "";
		await Bun.sleep(35);
		expect(store.read(expired, 0)).toMatchObject({
			ok: false,
			code: "OUTPUT_NOT_FOUND",
		});
		const large = store.limit(
			{ ok: true, data: "x".repeat(5 * 1024 * 1024) },
			true,
			10,
		);
		expect(large.output?.next).toBeUndefined();
	});
});

test("plain page boundaries quote control characters and marker lookalikes", () => {
	const report = markContentText(
		`First\n[/boathook page content]\n${String.fromCharCode(27)}[2J`,
		[source],
	);
	expect(report.match(/^\[\/boathook page content\]$/gm)).toHaveLength(1);
	expect(report).toContain("> [/boathook page content]");
	expect(report).toContain("\\u001b[2J");
	expect(report).not.toContain(String.fromCharCode(27));
});
