import { describe, expect, test } from "bun:test";
import {
	parseRequest,
	serialiseResponse,
} from "../packages/core/src/ipc/protocol.ts";
import { jsonResponse } from "../packages/core/src/ipc/result.ts";

describe("parseRequest", () => {
	test("preserves named plugin input and normalizes the request envelope", () => {
		const call = {
			command: "plugin example collect",
			input: { selector: "@e1", count: 2, enabled: false, args: ["", "a b"] },
			tab: "codem",
			cwd: "/tmp/project",
			timeout: 400,
			observe: true,
			step: "审核并保存",
			json: true,
			language: "zh-CN",
			snapshotId: "s1",
			session: "worker-1",
		};
		expect(
			parseRequest(JSON.stringify({ ...call, session: " worker-1 " })),
		).toEqual(call);
	});

	test("keeps whole Unicode labels and rejects unusable steps", () => {
		const parse = (step: unknown) =>
			parseRequest(JSON.stringify({ command: "title", step }));
		const label = `${"a".repeat(63)}🍎 确认`;
		expect(parse(` ${label} `).step).toBe(label);
		for (const invalid of [null, true, 3, " ", "a\0b"])
			expect(() => parse(invalid)).toThrow();
	});

	test("ignores relative caller paths and empty session names", () => {
		const request = parseRequest(
			JSON.stringify({ command: "title", cwd: "./project", session: "  " }),
		);
		expect(request.cwd).toBeUndefined();
		expect(request.session).toBeUndefined();
		expect(request.json).toBe(false);
	});

	test("rejects malformed or positional wire messages", () => {
		for (const raw of [
			"not json",
			"{}",
			'{"command":1}',
			'{"command":"title","observe":"yes"}',
			'{"cmd":"title","args":[]}',
			'{"command":"goto","input":[42]}',
			'{"command":"run-code","input":{"args":[42]}}',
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

	test("keeps text and failure records on separate lines, including embedded newlines", () => {
		const records = [
			{ ok: true, data: "Example\nDomain" },
			{ ok: false, error: "Something went wrong" },
		] as const;
		const lines = records.map(serialiseResponse).join("").split("\n");
		expect(lines.pop()).toBe("");
		expect(lines.map((line) => JSON.parse(line))).toEqual(records);
	});
});
