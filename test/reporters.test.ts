import { describe, expect, test } from "bun:test";
import {
	formatFlowJson,
	formatFlowJUnit,
	formatFlowMarkdown,
} from "../packages/core/src/flows/reporters.ts";
import type { StepResult } from "../packages/core/src/flows/runner.ts";

// --- Fixtures ---

const PASSING_FLOW_RESULTS: StepResult[] = [
	{ stepNum: 1, description: "goto https://example.com", passed: true },
	{ stepNum: 2, description: "fill Email", passed: true },
	{
		stepNum: 3,
		description: "click Submit",
		passed: true,
		attachments: [
			{ name: "Screenshot", path: "/tmp/shot.png", contentType: "image/png" },
		],
	},
];

const FAILING_FLOW_RESULTS: StepResult[] = [
	{ stepNum: 1, description: "goto https://example.com", passed: true },
	{
		stepNum: 2,
		description: "click Submit",
		passed: false,
		error: "Element not found: 'Submit'",
		attachments: [
			{
				name: "Trace",
				path: "/tmp/flow & trace.zip",
				contentType: "application/zip",
			},
			{
				name: "Screenshot",
				path: "/tmp/failure.png",
				contentType: "image/png",
			},
		],
	},
];

const EMPTY_FLOW_RESULTS: StepResult[] = [];

// --- JSON Reporter: Flow ---

describe("formatFlowJson", () => {
	test("produces valid JSON", () => {
		const output = formatFlowJson("signup", PASSING_FLOW_RESULTS, 1500);
		expect(() => JSON.parse(JSON.stringify(output))).not.toThrow();
	});

	test("includes summary with correct counts for passing flow", () => {
		const parsed = formatFlowJson("signup", PASSING_FLOW_RESULTS, 1500);
		expect(parsed.name).toBe("signup");
		expect(parsed.status).toBe("passed");
		expect(parsed.summary.total).toBe(3);
		expect(parsed.summary.passed).toBe(3);
		expect(parsed.summary.failed).toBe(0);
		expect(parsed.duration_ms).toBe(1500);
	});

	test("includes step details", () => {
		const parsed = formatFlowJson("signup", PASSING_FLOW_RESULTS, 1500);
		expect(parsed.steps).toHaveLength(3);
		expect(parsed.steps[0].step).toBe(1);
		expect(parsed.steps[0].description).toBe("goto https://example.com");
		expect(parsed.steps[0].passed).toBe(true);
		expect(parsed.steps[2].attachments).toEqual(
			PASSING_FLOW_RESULTS[2]?.attachments,
		);
	});

	test("marks failed flows and includes error details", () => {
		const parsed = formatFlowJson("login", FAILING_FLOW_RESULTS, 800);
		expect(parsed.status).toBe("failed");
		expect(parsed.summary.failed).toBe(1);
		expect(parsed.steps[1].passed).toBe(false);
		expect(parsed.steps[1].error).toContain("Element not found");
		expect(parsed.steps[1].attachments).toEqual(
			FAILING_FLOW_RESULTS[1]?.attachments,
		);
	});

	test("handles empty results", () => {
		const parsed = formatFlowJson("empty", EMPTY_FLOW_RESULTS, 0);
		expect(parsed.status).toBe("passed");
		expect(parsed.summary.total).toBe(0);
		expect(parsed.steps).toHaveLength(0);
	});

	test("includes timestamp", () => {
		const parsed = formatFlowJson("signup", PASSING_FLOW_RESULTS, 1500);
		expect(parsed.timestamp).toBeDefined();
		expect(typeof parsed.timestamp).toBe("string");
		// ISO 8601 format check
		expect(new Date(parsed.timestamp).toISOString()).toBe(parsed.timestamp);
	});
});

test("JUnit references each attachment on a failed step", () => {
	const output = formatFlowJUnit("failed", FAILING_FLOW_RESULTS, 100);
	expect(output).toContain("[[ATTACHMENT|/tmp/flow &amp; trace.zip]]");
	expect(output).toContain("[[ATTACHMENT|/tmp/failure.png]]");
	expect(output.match(/<system-out>/g)).toHaveLength(1);
});

// --- Markdown Reporter: Flow ---

describe("formatFlowMarkdown", () => {
	test("includes flow name in heading", () => {
		const md = formatFlowMarkdown("signup", PASSING_FLOW_RESULTS, 1500);
		expect(md).toContain("# Flow: signup");
	});

	test("includes summary line with passed and failed counts", () => {
		const md = formatFlowMarkdown("signup", PASSING_FLOW_RESULTS, 1500);
		expect(md).toContain("3 passed");
		expect(md).toContain("0 failed");
		expect(md).toContain("3 total");
		expect(md).toContain("1.50s");
	});

	test("shows failed count in summary for failing flow", () => {
		const md = formatFlowMarkdown("login", FAILING_FLOW_RESULTS, 800);
		expect(md).toContain("1 passed");
		expect(md).toContain("1 failed");
		expect(md).toContain("2 total");
	});

	test("lists each step with pass/fail indicator", () => {
		const md = formatFlowMarkdown("login", FAILING_FLOW_RESULTS, 800);
		expect(md).toMatch(/✓.*goto/);
		expect(md).toMatch(/✗.*click Submit/);
	});

	test("includes error details for failed steps", () => {
		const md = formatFlowMarkdown("login", FAILING_FLOW_RESULTS, 800);
		expect(md).toContain("Element not found");
	});

	test("includes screenshot paths", () => {
		const md = formatFlowMarkdown("signup", PASSING_FLOW_RESULTS, 1500);
		expect(md).toContain("/tmp/shot.png");
	});

	test("handles empty results", () => {
		const md = formatFlowMarkdown("empty", EMPTY_FLOW_RESULTS, 0);
		expect(md).toContain("# Flow: empty");
		expect(md).toContain("0 passed");
		expect(md).toContain("0 failed");
		expect(md).toContain("0 total");
	});
});
