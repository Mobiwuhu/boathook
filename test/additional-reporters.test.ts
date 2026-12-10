import { describe, expect, test } from "bun:test";
import {
	formatFlowAllureJson,
	formatFlowHtml,
	formatFlowTap,
} from "../packages/core/src/flows/reporters.ts";
import type { StepResult } from "../packages/core/src/flows/runner.ts";

const RESULTS: StepResult[] = [
	{ stepNum: 1, description: "goto", passed: true },
	{
		stepNum: 2,
		description: "submit",
		passed: false,
		error: "boom",
		attachments: [
			{
				name: "Request & response",
				path: "/tmp/network.json",
				contentType: "application/json",
			},
		],
	},
];

describe("additional reporters", () => {
	test("formats TAP output", () => {
		const tap = formatFlowTap("smoke", RESULTS);
		expect(tap).toContain("TAP version 13");
		expect(tap).toContain("1..2");
		expect(tap).toContain("not ok 2 - Step 2: submit");
		expect(tap).toContain(
			`  attachments: ${JSON.stringify(RESULTS[1]?.attachments)}`,
		);
	});

	test("numbers TAP assertions sequentially even when step numbers repeat", () => {
		const tap = formatFlowTap("matrix", [
			{ stepNum: 1, description: "[admin] goto", passed: true },
			{ stepNum: 1, description: "[viewer] goto", passed: true },
		]);
		expect(tap).toContain("ok 1 - Step 1: [admin] goto");
		expect(tap).toContain("ok 2 - Step 1: [viewer] goto");
	});

	test("formats allure-compatible json", () => {
		const parsed = formatFlowAllureJson("smoke", RESULTS, 600);
		expect(parsed.name).toBe("smoke");
		expect(parsed.status).toBe("failed");
		expect(parsed.steps).toHaveLength(2);
		expect(parsed.steps[1]?.attachments).toEqual([
			{
				name: "Request & response",
				source: "/tmp/network.json",
				type: "application/json",
			},
		]);
	});

	test("formats searchable html output", () => {
		const html = formatFlowHtml("smoke", RESULTS, 600);
		expect(html).toContain('data-step="2"');
		expect(html).toContain('<input id="flow-search"');
		expect(html).toContain('addEventListener("input"');
		expect(html).toContain("Request &amp; response: /tmp/network.json");
	});
});
