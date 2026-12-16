import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright";
import { handleApiAssert } from "../packages/core/src/commands/api-assert.ts";
import { prepareCommandArgs } from "../packages/core/src/commands/prepare.ts";
import { runFlow } from "../packages/core/src/flows/runner.ts";

const page = {
	waitForResponse: async () => ({
		url: () => "http://localhost/api/example",
		request: () => ({ method: () => "GET" }),
		status: () => 200,
		text: async () => '{"found":true}',
	}),
} as unknown as Page;
const wrongStatus = ["/api/example", "--status", "404"];

test("text and JSON preserve failed API assertions", async () => {
	const text = await handleApiAssert(page, wrongStatus);
	expect(text).toMatchObject({
		ok: false,
		error: expect.stringContaining("[FAIL] Status: 200 (expected 404)"),
	});
	const json = await handleApiAssert(page, wrongStatus, { json: true });
	expect(json.ok).toBe(false);
	if (!json.ok)
		expect(JSON.parse(json.error).assertions).toEqual([
			{ name: "Status", passed: false, detail: "200 (expected 404)" },
		]);
});

test("a failed API assertion stops a JSON flow", async () => {
	const response = await runFlow(
		{
			steps: [
				{
					command: "api-assert",
					input: { pattern: "/api/example", status: "404" },
				},
				{
					command: "api-assert",
					input: { pattern: "/api/example", status: "200" },
				},
			],
		},
		{},
		{
			readCondition: async () => {
				throw new Error("No condition needs a page.");
			},
			execute: (step) => handleApiAssert(page, step.args ?? [], { json: true }),
		},
	);
	expect(response).toMatchObject({
		completed: false,
		results: [{ description: "api-assert", passed: false }],
	});
});

test("api-assert reads its schema from the caller directory", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "boathook-api-assert-"));
	try {
		const path = join(cwd, "schema.json");
		await Bun.write(
			path,
			JSON.stringify({ type: "object", required: ["found"] }),
		);
		const args = await prepareCommandArgs(
			"api-assert",
			["/api/example", "--schema", "schema.json"],
			cwd,
		);
		const result = await handleApiAssert(page, args, { json: true });
		expect(result).toMatchObject({
			ok: true,
			data: {
				assertions: [
					{ name: "Schema", passed: true, detail: `Valid against ${path}` },
				],
			},
		});
	} finally {
		await rm(cwd, { recursive: true });
	}
});
