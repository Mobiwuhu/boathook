import { describe, expect, mock, test } from "bun:test";
import { handleStorage } from "../packages/core/src/commands/storage.ts";

function mockPage(result: object) {
	return { evaluate: mock(() => Promise.resolve(result)) } as never;
}

describe("storage get --json", () => {
	test("returns keys without values for bulk reads", async () => {
		const entries = [{ key: "theme" }, { key: "lang" }];
		const response = await handleStorage(
			mockPage({ kind: "entries", entries }),
			"local",
			{ action: "get", values: false },
			true,
		);
		expect(response).toMatchObject({ ok: true, data: entries });
	});

	test("returns an empty array for empty storage", async () => {
		const response = await handleStorage(
			mockPage({ kind: "entries", entries: [] }),
			"local",
			{ action: "get", values: false },
			true,
		);
		expect(response).toMatchObject({ ok: true, data: [] });
	});

	test.each([
		"",
		null,
	])("distinguishes %p in a single-key read", async (value) => {
		const response = await handleStorage(
			mockPage({ kind: "value", key: "key", value }),
			"session",
			{ action: "get", key: "key", values: false },
			true,
		);
		expect(response).toMatchObject({ ok: true, data: { key: "key", value } });
	});
});
