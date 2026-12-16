import { expect, test } from "bun:test";
import type { Page } from "playwright";
import { evaluateFlowCondition } from "../packages/core/src/commands/assert.ts";
import type {
	FlowCommand,
	FlowConfig,
} from "../packages/core/src/config/schema.ts";
import { dryRunFlow, runFlow } from "../packages/core/src/flows/runner.ts";
import type { Response } from "../packages/core/src/ipc/result.ts";

test("interpolates arguments once and executes only the selected branches", async () => {
	const commands: FlowCommand[] = [];
	let url = "about:blank";
	const flow: FlowConfig = {
		steps: [
			{ command: "goto", input: { url: "{{url}}" } },
			{
				if: {
					condition: { urlContains: "{{path}}" },
					// biome-ignore lint/suspicious/noThenProperty: flow branch schema.
					then: [{ command: "plugin fixture read", json: true }],
					else: [{ command: "unexpected" }],
				},
			},
			{
				while: {
					condition: { urlPattern: "example" },
					steps: [{ command: "title" }],
					maxIterations: 2,
				},
			},
		],
	};
	const result = await runFlow(
		flow,
		{ url: "https://example.test/open", path: "/open" },
		{
			readCondition: (condition) =>
				evaluateFlowCondition({ url: () => url } as Page, condition),
			async execute(step) {
				commands.push(step);
				if (step.command === "goto") url = step.input?.url ?? url;
				return { ok: true, format: "json", data: step.command };
			},
		},
	);
	expect(commands.map(({ command }) => command)).toEqual([
		"goto",
		"plugin fixture read",
		"title",
		"title",
	]);
	expect(commands[0]?.input).toEqual({ url: "https://example.test/open" });
	expect(commands[1]?.json).toBe(true);
	expect(
		result.results.map(({ stepNum, response }) => [
			stepNum,
			response?.ok && response.data,
		]),
	).toEqual([
		[1, "goto"],
		[2, "plugin fixture read"],
		[3, "title"],
		[4, "title"],
	]);
	expect(result.completed).toBe(true);
});

test("a failed action stops by default and keeps all earlier responses", async () => {
	const attachments = [
		{
			name: "Assertion evidence",
			path: "/evidence.png",
			contentType: "image/png",
		},
	];
	const failure: Response = {
		ok: false,
		error: "Assertion failed",
		code: "ASSERTION_FAILED",
		attachments,
	};
	const runtime = {
		readCondition: async () => {
			throw new Error("No condition needs a page.");
		},
		async execute({ command }: FlowCommand): Promise<Response> {
			return command === "assert visible"
				? failure
				: { ok: true, data: command };
		},
	};
	const flow = {
		steps: [
			{ command: "title" },
			{ command: "assert visible" },
			{ command: "url" },
		],
	};
	const stopped = await runFlow(flow, {}, runtime);
	expect(stopped.completed).toBe(false);
	expect(stopped.results.map(({ response }) => response)).toEqual([
		{ ok: true, data: "title" },
		{ ok: false, error: "Assertion failed", code: "ASSERTION_FAILED" },
	]);
	expect(stopped.results[1]?.attachments).toEqual(attachments);
	const continued = await runFlow(flow, {}, runtime, { continueOnError: true });
	expect(continued.completed).toBe(true);
	expect(continued.results.map(({ passed }) => passed)).toEqual([
		true,
		false,
		true,
	]);
});

test("an uncertain outcome stops subsequent commands even with continue-on-error", async () => {
	const response = {
		ok: false as const,
		code: "COMMAND_OUTCOME_UNKNOWN",
		error: "Timed out",
		exitCode: 3,
	};
	const result = await runFlow(
		{ steps: [{ command: "wait" }, { command: "goto" }] },
		{},
		{
			readCondition: async () => {
				throw new Error("No condition needs a page.");
			},
			execute: async () => response,
		},
		{ continueOnError: true },
	);
	expect(result.results).toHaveLength(1);
	expect(result.completed).toBe(false);
});

test("cancellation prevents the next step while retaining finished output", async () => {
	const abort = new AbortController();
	const attachments = [
		{ name: "Fixture image", path: "/fixture.png", contentType: "image/png" },
	];
	const result = await runFlow(
		{
			steps: [{ command: "plugin fixture capture" }, { command: "title" }],
		},
		{},
		{
			readCondition: async () => {
				throw new Error("No condition needs a page.");
			},
			signal: abort.signal,
			execute: async () => {
				abort.abort();
				return { ok: true, data: "Captured fixture", attachments };
			},
		},
	);
	expect(result.results).toHaveLength(1);
	expect(result.results[0]?.attachments).toEqual(attachments);
	expect(result.completed).toBe(false);
});

test("dry run previews nested branches without executing them", () => {
	const plan = dryRunFlow(
		{
			steps: [
				{
					if: {
						condition: { urlContains: "{{path}}" },
						// biome-ignore lint/suspicious/noThenProperty: flow branch schema.
						then: [{ command: "title" }],
						else: [{ command: "url" }],
					},
				},
			],
		},
		{ path: "/dashboard" },
	);
	expect(plan).toContain(
		"if urlContains /dashboard\n    title\n  else\n    url",
	);
});
