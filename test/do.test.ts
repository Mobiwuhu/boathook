import { describe, expect, test } from "bun:test";
import {
	plannerUsage,
	workflowsCommands,
} from "../packages/core/src/commands/definitions/workflows.ts";
import {
	buildSystemPrompt,
	buildUserPrompt,
	capCommands,
	formatDryRun,
	formatPlan,
	parseCommandList,
} from "../packages/core/src/commands/do.ts";

test("do and assert-ai reject invalid model inputs at preparation", () => {
	for (const name of ["do", "assert-ai"] as const) {
		const cmd = workflowsCommands[name];
		for (const args of [
			[],
			["   "],
			["goal", "--verbose"],
			["goal", "--provider", "unknown"],
			["goal", "--provider", "anthropic", "--base-url", "https://example.com"],
			["goal", "--model", "first", "--model", "second"],
		])
			expect(cmd.prepare(name, args).ok).toBe(false);
		expect(
			cmd.prepare(name, [
				"click",
				"login",
				"--base-url",
				"http://localhost:65531",
				"--model",
				"fixture",
			]).ok,
		).toBe(true);
	}
	expect(
		workflowsCommands.do.prepare("do", [
			"click",
			"login",
			"--env",
			"qa",
			"--dry-run",
		]).ok,
	).toBe(true);
});
describe("buildSystemPrompt", () => {
	test("includes available commands", () => {
		const prompt = buildSystemPrompt(undefined, plannerUsage());
		expect(prompt).toContain("Available boathook commands:");
		expect(prompt).toContain("goto <url>");
		expect(prompt).toContain("snapshot");
		expect(prompt).toContain("click <@ref");
		expect(prompt).toContain("screenshot take");
		expect(prompt).not.toContain("screenshot [path]");
	});

	test("includes max steps rule", () => {
		const prompt = buildSystemPrompt(undefined, plannerUsage());
		expect(prompt).toContain("Maximum 20 commands");
	});

	test("includes env info when provided", () => {
		const prompt = buildSystemPrompt("staging", plannerUsage());
		expect(prompt).toContain("Available environment for login: staging");
	});

	test("omits env line when not provided", () => {
		const prompt = buildSystemPrompt(undefined, plannerUsage());
		expect(prompt).not.toContain("Available environment for login");
	});

	test("includes JSON output instruction", () => {
		const prompt = buildSystemPrompt(undefined, plannerUsage());
		expect(prompt).toContain("JSON array of command strings");
	});

	test("limits the plan to the advertised commands", () => {
		const prompt = buildSystemPrompt(undefined, plannerUsage());
		expect(prompt).toContain("Use only the commands listed above");
	});
});

describe("buildUserPrompt", () => {
	test("includes current URL", () => {
		const prompt = buildUserPrompt("https://example.com", "click login");
		expect(prompt).toContain("Current page: https://example.com");
	});

	test("includes instruction", () => {
		const prompt = buildUserPrompt(
			"https://example.com",
			"fill the search box",
		);
		expect(prompt).toContain("Instruction: fill the search box");
	});
});

describe("parseCommandList", () => {
	test("rejects non-command values", () => {
		for (const raw of ["[{}]", '[" "]', "[null]"])
			expect(parseCommandList(raw)).toBeNull();
	});
	test("parses valid JSON array", () => {
		const result = parseCommandList(
			'["goto https://example.com", "snapshot", "click @e1"]',
		);
		expect(result).toEqual([
			"goto https://example.com",
			"snapshot",
			"click @e1",
		]);
	});

	test("extracts JSON array from surrounding text", () => {
		const result = parseCommandList(
			'Here are the commands:\n["goto https://example.com"]\nDone.',
		);
		expect(result).toEqual(["goto https://example.com"]);
	});

	test("returns null for non-JSON text", () => {
		expect(parseCommandList("just some text")).toBeNull();
	});

	test("returns null for invalid JSON", () => {
		expect(parseCommandList("[not valid json}")).toBeNull();
	});

	test("returns null for non-array JSON", () => {
		expect(parseCommandList('{"key": "value"}')).toBeNull();
	});

	test("handles empty array", () => {
		const result = parseCommandList("[]");
		expect(result).toEqual([]);
	});
});

describe("capCommands", () => {
	test("returns commands unchanged when under limit", () => {
		const cmds = ["goto https://example.com", "snapshot"];
		expect(capCommands(cmds)).toEqual(cmds);
	});

	test("caps at 20 commands", () => {
		const cmds = Array.from({ length: 25 }, (_, i) => `command ${i}`);
		const capped = capCommands(cmds);
		expect(capped).toHaveLength(20);
		expect(capped[0]).toBe("command 0");
		expect(capped[19]).toBe("command 19");
	});

	test("returns exactly 20 when at the limit", () => {
		const cmds = Array.from({ length: 20 }, (_, i) => `command ${i}`);
		expect(capCommands(cmds)).toHaveLength(20);
	});
});

describe("formatDryRun", () => {
	test("formats commands with numbered list", () => {
		const result = formatDryRun([
			"goto https://example.com",
			"snapshot",
			"click @e1",
		]);
		expect(result).toContain("Planned commands:");
		expect(result).toContain(
			"1. boathook --session NAME goto https://example.com",
		);
		expect(result).toContain("2. boathook --session NAME snapshot");
		expect(result).toContain("3. boathook --session NAME click @e1");
	});
});

describe("formatPlan", () => {
	test("formats plan with count and execution instruction", () => {
		const result = formatPlan(["goto https://example.com", "snapshot"]);
		expect(result).toContain("Planned 2 commands:");
		expect(result).toContain(
			"1. boathook --session NAME goto https://example.com",
		);
		expect(result).toContain("2. boathook --session NAME snapshot");
		expect(result).toContain(
			"Execute these commands sequentially to complete the task.",
		);
	});
});
