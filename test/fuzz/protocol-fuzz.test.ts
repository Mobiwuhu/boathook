import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { parseRequest } from "../../packages/core/src/ipc/protocol.ts";

describe("fuzz: protocol parser", () => {
	test("invalid wire timeouts never replace the command default", () => {
		fc.assert(
			fc.property(
				fc.oneof(
					fc.integer({ max: 0 }),
					fc.integer({ min: 2_147_483_648, max: Number.MAX_SAFE_INTEGER }),
					fc.string(),
				),
				(timeout) => {
					const request = parseRequest(
						JSON.stringify({ command: "title", timeout }),
					);
					expect(request.timeout).toBeUndefined();
				},
			),
			{ numRuns: 1000 },
		);
	});

	test("parseRequest preserves arbitrary command names and string arguments", () => {
		fc.assert(
			fc.property(
				fc.stringMatching(/^[a-z]{1,15}$/),
				fc.array(fc.string()),
				(command, args) => {
					const payload = { command, input: { args } };
					expect(parseRequest(JSON.stringify(payload))).toMatchObject(payload);
				},
			),
		);
	});
});
