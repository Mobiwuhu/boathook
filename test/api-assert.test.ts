import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright";
import { commandOperands } from "../packages/core/src/commands/call.ts";
import type { PageInvocation } from "../packages/core/src/commands/definitions/definition.ts";
import { diagnosticsCommands } from "../packages/core/src/commands/definitions/diagnostics.ts";
import { runFlow } from "../packages/core/src/flows/runner.ts";
import type { CommandFields } from "../packages/core/src/ipc/protocol.ts";
import { prepareCli } from "./support/commands.ts";

function fixturePage(body = async () => Buffer.from('{"found":true}')) {
	return {
		waitForResponse: async () => ({
			url: () => "http://localhost/api/example",
			request: () => ({
				method: () => "GET",
				timing: () => ({ requestStart: 4, responseStart: 12 }),
			}),
			status: () => 200,
			headers: () => ({ "x-result": "one:two", "x-present": "" }),
			body,
		}),
	} as unknown as Page;
}
const page = fixturePage();

const prepare = (args: string[]) =>
	prepareCli(diagnosticsCommands["api-assert"], "api-assert", args);
function runApiAssert(
	args: string[] | CommandFields,
	json = false,
	target = page,
) {
	const planned = Array.isArray(args)
		? prepare(args)
		: diagnosticsCommands["api-assert"].prepare("api-assert", args);
	return planned.ok
		? planned.run({ page: target, request: { json } } as PageInvocation)
		: planned;
}

const wrongStatus = ["/api/example", "--status", "404"];

test("text and JSON preserve failed API assertions", async () => {
	const text = await runApiAssert(wrongStatus);
	expect(text).toMatchObject({
		ok: false,
		error: expect.stringContaining("[FAIL] Status: 200 (expected 404)"),
	});
	const json = await runApiAssert(wrongStatus, true);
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
			execute: async (step) => runApiAssert(commandOperands(step).fields, true),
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
		const args = commandOperands(
			{
				command: "api-assert",
				input: { pattern: "/api/example", schema: "schema.json" },
			},
			undefined,
			cwd,
		).fields;
		const result = await runApiAssert(args, true);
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

test.each([
	["--status", "200junk"],
	["--status", "200.5"],
	["--status", "700"],
	["--timing", "<10ms-extra"],
	["--max-size", "1mb-extra"],
	["--max-size", "99999999999999999gb"],
	["--header", "bad-header"],
	["--header", "invalid name: a"],
	["--method", "GET HEAD"],
])("rejects malformed API assertion arguments before browser work: %s %s", (...args) => {
	expect(prepare(["/api/example", ...args])).toMatchObject({
		ok: false,
		code: "INVALID_ARGUMENTS",
	});
});

test("checks every requested header and supports values containing colons", async () => {
	const result = await runApiAssert([
		"/api/example",
		"--header",
		"X-Result: one:two",
		"--header",
		"X-Present:*",
		"--header",
		"X-Other:*",
	]);
	expect(result.ok).toBe(false);
	if (!result.ok) {
		expect(result.error).toContain("[PASS] Header X-Result");
		expect(result.error).toContain("[PASS] Header X-Present");
		expect(result.error).toContain("[FAIL] Header X-Other");
	}
});

test("fails negative body and size checks when the response body is unreadable", async () => {
	const result = await runApiAssert(
		["/api/example", "--body-not-contains", "secret", "--max-size", "10kb"],
		true,
		fixturePage(async () => {
			throw new Error("body unavailable");
		}),
	);
	expect(result.ok).toBe(false);
	if (!result.ok)
		expect(JSON.parse(result.error)).toMatchObject({
			size: null,
			assertions: [
				{
					name: "Body not contains",
					passed: false,
					detail: "Read response body: body unavailable",
				},
				{
					name: "Size",
					passed: false,
					detail: "Read response body: body unavailable",
				},
			],
		});
});

test("rejects unsupported schema assertions before waiting for a response", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "boathook-api-assert-"));
	try {
		const path = join(cwd, "schema.json");
		await Bun.write(
			path,
			JSON.stringify({ type: "object", additionalProperties: false }),
		);
		expect(prepare(["/api/example", "--schema", path])).toMatchObject({
			ok: false,
			code: "INVALID_ARGUMENTS",
			error: expect.stringContaining("additionalProperties"),
		});
	} finally {
		await rm(cwd, { recursive: true });
	}
});
