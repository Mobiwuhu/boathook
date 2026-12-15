import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workflowsCommands } from "../packages/core/src/commands/definitions/workflows.ts";
import { handleFlow, listFlows } from "../packages/core/src/commands/flow.ts";
import type { FlowCommand } from "../packages/core/src/config/schema.ts";
import type { Response } from "../packages/core/src/ipc/result.ts";

let projectDir: string;
const execute = mock(
	async ({ command }: FlowCommand): Promise<Response> =>
		command === "assert"
			? { ok: false, error: "Visible element missing" }
			: { ok: true, data: "Result" },
);
const runtime = {
	execute,
	page: async () => {
		throw new Error("No condition needs a page.");
	},
};

beforeEach(async () => {
	projectDir = await mkdtemp(join(tmpdir(), "boathook-flow-"));
	execute.mockClear();
	await Bun.write(
		join(projectDir, "flows", "check.json"),
		JSON.stringify({
			description: "Page smoke test",
			variables: ["url"],
			steps: [
				{ command: "goto", input: { url: "{{url}}" } },
				{ command: "assert", input: { type: "visible", operands: ["main"] } },
			],
		}),
	);
});

afterEach(async () => {
	await rm(projectDir, { recursive: true, force: true });
});

test("discovers project flow files and executes edits without a restart", async () => {
	const listed = listFlows(projectDir);
	expect(listed).toMatchObject({
		ok: true,
		data: expect.stringContaining("check — Page smoke test"),
	});
	await Bun.write(
		join(projectDir, "flows", "check.json"),
		JSON.stringify({ steps: [{ command: "url" }] }),
	);
	const result = await handleFlow({ target: "check" }, {}, runtime, {
		projectDir,
	});
	expect(result.ok).toBe(true);
	expect(execute).toHaveBeenCalledWith({ command: "url" });
});

test("requires variables before executing any step", async () => {
	const result = await handleFlow({ target: "check" }, {}, runtime, {
		projectDir,
	});
	expect(result).toMatchObject({
		ok: false,
		code: "MISSING_FLOW_VARIABLE",
		error: expect.stringContaining("url"),
	});
	expect(execute).not.toHaveBeenCalled();
});

test("a failing JUnit report is retained as XML with a failed exit receipt", async () => {
	const result = await handleFlow(
		{ target: "./flows/check.json" },
		{
			var: ["url=https://example.test/?q=a=b"],
			reporter: "junit",
			junitProperty: ["environment=ci"],
		},
		runtime,
		{ cwd: projectDir },
	);
	expect(result).toMatchObject({ ok: false, code: "FLOW_FAILED", exitCode: 1 });
	if (result.ok || typeof result.report?.data !== "string")
		throw new Error("expected JUnit report");
	expect(result.report.data).toStartWith(
		'<?xml version="1.0" encoding="UTF-8"?>',
	);
	expect(result.report.data).toContain('failures="1"');
	expect(result.report.data).toContain('name="environment" value="ci"');
	expect(execute).toHaveBeenCalledWith({
		command: "goto",
		input: { url: "https://example.test/?q=a=b" },
	});
});

test("JSON includes each result and the stopping decision", async () => {
	const result = await handleFlow(
		{ target: "check" },
		{
			var: ["url=https://example.test"],
		},
		runtime,
		{ projectDir, json: true },
	);
	expect(result).toMatchObject({
		ok: false,
		report: {
			data: {
				stoppedEarly: true,
				steps: [
					{ passed: true, response: { ok: true, data: "Result" } },
					{
						passed: false,
						response: { ok: false, error: "Visible element missing" },
					},
				],
			},
		},
	});
});

test("flow options use the command parser for validation", () => {
	const prepare = (args: string[]) =>
		workflowsCommands.flow.actions.run.prepare("flow run", args);
	expect(
		prepare(["check", "--var", "name=", "--var", "url=https://example.test"])
			.ok,
	).toBe(true);
	expect(prepare(["check", "--var", "malformed"])).toMatchObject({
		ok: false,
		code: "INVALID_ARGUMENTS",
	});
	expect(prepare(["check", "--webhook"])).toMatchObject({
		ok: false,
		code: "INVALID_ARGUMENTS",
	});
});
