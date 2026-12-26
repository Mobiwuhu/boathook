import { describe, expect, mock, test } from "bun:test";
import {
	type AccessibilityNode,
	clearRefs,
	markStale,
} from "../packages/core/src/browser/refs.ts";
import { pageCommands } from "../packages/core/src/commands/definitions/page.ts";
import { prepareCli } from "./support/commands.ts";

function handleUpload(page: never, args: string[]) {
	const call = prepareCli(pageCommands.upload, "upload", args);
	return call.ok
		? call.run({ target: () => page, request: {} } as never)
		: call;
}

import { assignRefs } from "./support/refs.ts";

function makeTree(...children: AccessibilityNode[]): AccessibilityNode {
	return { role: "WebArea", name: "Page", children };
}

function mockPage() {
	return {
		locator: mock((_role: string, _opts?: Record<string, unknown>) => ({
			count: async () => 1,

			nth: mock((_n: number) => ({
				setInputFiles: mock(() => Promise.resolve()),
			})),
			setInputFiles: mock(() => Promise.resolve()),
		})),
	} as never;
}

describe("handleUpload", () => {
	test("returns error when target arg is missing", async () => {
		clearRefs();
		const page = mockPage();

		const result = await handleUpload(page, []);

		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.code).toBe("INVALID_ARGUMENTS");
		}
	});

	test("uploads to a selector", async () => {
		const result = await handleUpload(mockPage(), ["#files", "package.json"]);
		expect(result).toEqual({ ok: true, data: "Uploaded 1 file to #files." });
	});

	test("returns error when no file paths provided", async () => {
		clearRefs();
		assignRefs(
			makeTree({ role: "button", name: "Upload", children: [] }),
			"default",
		);
		const page = mockPage();

		const result = await handleUpload(page, ["@e1"]);

		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.code).toBe("INVALID_ARGUMENTS");
		}
	});

	test("returns error for unknown ref", async () => {
		clearRefs();
		assignRefs(
			makeTree({ role: "button", name: "Upload", children: [] }),
			"default",
		);
		const page = mockPage();

		const result = await handleUpload(page, ["@e99", "/tmp/file.pdf"]);

		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("Unknown ref");
		}
	});

	test("returns stale error after navigation", async () => {
		clearRefs();
		assignRefs(
			makeTree({ role: "button", name: "Upload", children: [] }),
			"default",
		);
		markStale();
		const page = mockPage();

		const result = await handleUpload(page, ["@e1", "/tmp/file.pdf"]);

		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("stale");
		}
	});

	test("returns error when file does not exist", async () => {
		clearRefs();
		assignRefs(
			makeTree({ role: "button", name: "Upload", children: [] }),
			"default",
		);
		const page = mockPage();

		const result = await handleUpload(page, [
			"@e1",
			"/tmp/nonexistent-file-abc123.pdf",
		]);

		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("does not exist");
		}
	});

	test("uploads a single file and returns confirmation", async () => {
		clearRefs();
		assignRefs(
			makeTree({ role: "button", name: "Choose File", children: [] }),
			"default",
		);
		const page = mockPage();

		// Use a file that definitely exists
		const result = await handleUpload(page, ["@e1", "package.json"]);

		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data).toContain("Uploaded");
			expect(result.data).toContain("1 file");
			expect(result.data).toContain("@e1");
		}
	});

	test("reports a directory without claiming it contains one file", async () => {
		const result = await handleUpload(mockPage(), ["#folder", "test"]);
		expect(result).toEqual({
			ok: true,
			data: "Uploaded directory to #folder.",
		});
	});

	test("uploads multiple files and returns confirmation", async () => {
		clearRefs();
		assignRefs(
			makeTree({ role: "button", name: "Choose Files", children: [] }),
			"default",
		);
		const page = mockPage();

		const result = await handleUpload(page, [
			"@e1",
			"package.json",
			"tsconfig.json",
		]);

		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data).toContain("Uploaded");
			expect(result.data).toContain("2 files");
			expect(result.data).toContain("@e1");
		}
	});

	test("returns error when any file in a multi-file upload does not exist", async () => {
		clearRefs();
		assignRefs(
			makeTree({ role: "button", name: "Upload", children: [] }),
			"default",
		);
		const page = mockPage();

		const result = await handleUpload(page, [
			"@e1",
			"package.json",
			"/tmp/nonexistent-abc123.pdf",
		]);

		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("does not exist");
		}
	});
});
