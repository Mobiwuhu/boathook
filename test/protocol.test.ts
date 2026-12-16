import { describe, expect, test } from "bun:test";
import type { Response } from "../packages/core/src/ipc/protocol.ts";
import {
	parseRequest,
	serialiseResponse,
	shutdownCommand,
} from "../packages/core/src/ipc/protocol.ts";
import { jsonResponse } from "../packages/core/src/ipc/result.ts";

describe("parseRequest", () => {
	for (const [command, input] of [
		["goto", { url: "https://example.com" }],
		["text", {}],
		[shutdownCommand, {}],
		["snapshot", { i: true }],
		["click", { selector: "@e1" }],
		["fill", { selector: "@e3", value: "hello world" }],
		["select", { selector: "@e5", option: "Admin" }],
		["auth-state save", { path: "/tmp/auth.json" }],
		["login", { env: "staging" }],
		["tab list", {}],
		["tab switch", {}],
		["plugin example collect", { count: 2 }],
		["status", {}],
		["flow run", { target: "./check.json" }],
	] as const) {
		test(`parses ${command} with a named input`, () => {
			const call = {
				command,
				input,
				tab: "codem",
				cwd: "/tmp/project",
				timeout: 400,
				observe: true,
				json: true,
				session: "worker-1",
			};
			expect(parseRequest(JSON.stringify(call))).toEqual(call);
		});
	}
	test("rejects malformed or positional wire messages", () => {
		for (const raw of [
			"not json",
			"{}",
			'{"command":1}',
			'{"command":"title","observe":"yes"}',
			'{"cmd":"title","args":[]}',
			'{"command":"goto","input":[42]}',
			'{"command":"run","input":{"args":[42]}}',
		])
			expect(() => parseRequest(raw)).toThrow();
	});
});

describe("serialiseResponse", () => {
	test("serialises structured data as a value in the envelope", () => {
		const response = jsonResponse({
			title: "42",
			links: ["https://example.com"],
		});
		expect(JSON.parse(serialiseResponse(response))).toEqual({
			ok: true,
			format: "json",
			data: { title: "42", links: ["https://example.com"] },
		});
	});

	test("serialises a success response", () => {
		const response: Response = { ok: true, data: "Example Domain" };
		const json = serialiseResponse(response);
		expect(JSON.parse(json)).toEqual({ ok: true, data: "Example Domain" });
	});

	test("serialises an error response", () => {
		const response: Response = { ok: false, error: "Something went wrong" };
		const json = serialiseResponse(response);
		expect(JSON.parse(json)).toEqual({
			ok: false,
			error: "Something went wrong",
		});
	});

	test("output ends with a newline", () => {
		const json = serialiseResponse({ ok: true, data: "test" });
		expect(json.endsWith("\n")).toBe(true);
	});
});
