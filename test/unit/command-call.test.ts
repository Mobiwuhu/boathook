import { expect, test } from "bun:test";
import { indexCommands, matchCommand } from "@boathook/plugin-sdk";
import { z } from "incur";
import { local } from "../../apps/cli/src/cli/local.ts";
import {
	commandCall,
	commandOperands,
} from "../../packages/core/src/commands/call.ts";
import {
	commandDescriptions,
	commandLeaves,
} from "../../packages/core/src/commands/catalog.ts";

test("new groups use complete paths and stop matching at a leaf", () => {
	const action = local("profile nested list", {
		description: "test",
		args: z.object({ name: z.string() }),
		run: ({ args }) => args.name,
	});
	const match = matchCommand(indexCommands([action]), [
		"profile",
		"nested",
		"list",
		"list",
	]);
	expect(match?.command.execute(match.argv)).toBe("list");
	expect(() => action.execute(["one", "two"])).toThrow();
	for (const names of [
		["tab", "tab close"],
		["tab close", "tab"],
		["tab close", "tab close"],
	])
		expect(() => indexCommands(names.map((name) => ({ name })))).toThrow(
			"Conflicting commands",
		);
});

test("every published browser path has a unique callable leaf", () => {
	const names = commandLeaves(commandDescriptions).map(({ name }) => name);
	expect(new Set(names).size).toBe(names.length);
	for (const path of names)
		expect(commandCall(path.split(" ")).command).toBe(path);
	const i18n = commandDescriptions.find(({ name }) => name === "i18n");
	expect(i18n?.flags).toEqual([]);
	expect(i18n?.actions?.["check-keys"]?.flags).toEqual(["--url", "--pattern"]);
	expect(() =>
		commandCall(["i18n", "check-keys", "--locales", "en"]),
	).toThrow();
});

test("terminal spelling and named input agree without smuggling options into positionals", () => {
	for (const [words, command, input] of [
		[["tab", "rename", "home"], "tab rename", { name: "home" }],
		[["snapshot", "-i"], "snapshot", { interactive: true }],
		[
			["snapshot", "--delta", "--full"],
			"snapshot",
			{ delta: true, full: true },
		],
		[
			["diff", "snapshot", "-b", "before.json"],
			"diff snapshot",
			{ baseline: "before.json" },
		],
		[
			[
				"diff",
				"url",
				"https://one.example/",
				"https://two.example/",
				"--screenshot",
			],
			"diff url",
			{
				baseline: "https://one.example/",
				current: "https://two.example/",
				screenshot: true,
			},
		],
		[["wait", "250"], "wait", { target: "250" }],
		[
			["wait", "#ready", "--state", "attached"],
			"wait",
			{ target: "#ready", state: "attached" },
		],
		[
			["wait", "--url", "**/dashboard", "--url-match", "glob"],
			"wait",
			{ url: "**/dashboard", urlMatch: "glob" },
		],
		[["flow", "run", "list"], "flow run", { target: "list" }],
		[
			["fill", "--name", "Email", "--", "--example"],
			"fill",
			{ name: "Email", value: "--example" },
		],
		[
			["run", "demo.ts", "--", "--json", "two words"],
			"run",
			{ file: "demo.ts", args: ["--json", "two words"] },
		],
	] as [string[], string, Record<string, string | boolean | string[]>][]) {
		expect(commandCall(words)).toEqual({ command, input });
		const { cmd, args } = commandOperands({ command, input });
		expect([cmd, ...args]).toEqual(words);
	}
	expect(() =>
		commandOperands({ command: "tab close", input: { name: "other" } }),
	).toThrow();
	expect(() =>
		commandOperands({ command: "tab new", input: { url: "--name" } }),
	).toThrow();
	expect(() =>
		commandCall(["tab", "new", "--name", "one", "--name", "two"]),
	).toThrow();
	expect(() => commandCall(["tab", "missing"])).toThrow();
});

test("action operands keep option order separate from literal values and refs", () => {
	for (const [words, expected] of [
		[
			["fill", "@e3", ""],
			["--", "@e3", ""],
		],
		[
			["fill", "#a", "--", "--name"],
			["--", "#a", "--name"],
		],
		[
			["select", "#a", "one", "two", "--by", "label"],
			["--by", "label", "--", "#a", "one", "two"],
		],
		[
			["select", "--selector", "#a", "--by", "value", "--", "--by"],
			["--selector", "#a", "--by", "value", "--", "--by"],
		],
	] as [string[], string[]][])
		expect(commandOperands(commandCall(words)).args).toEqual(expected);
	expect(
		commandCall([
			"find",
			"role",
			"button",
			"click",
			"--name",
			"click",
			"--exact",
		]),
	).toEqual({
		command: "find role",
		input: { role: "button", action: "click", name: "click", exact: true },
	});
});
test("invalid action inputs fail before a browser command runs", () => {
	for (const words of [
		["fill", "@e1"],
		["fill", "--name", "Email"],
		["fill", "#x", "a", "b"],
		["select", "#s"],
		["select", "#s", "a", "--by", "label", "--by", "value"],
		["click", "#x", "--near", "Text", "--index", "0"],
		["click", "--name", "Name", "--selector", "#x"],
		["goto", "--", "home"],
	])
		expect(() => commandOperands(commandCall(words))).toThrow();
	for (const input of [
		{ ref: "@e2", selector: "#x", value: "v" },
		{ ref: "@e1", value: ["a", "b"] },
		{ selector: "#x" },
	])
		expect(() => commandOperands({ command: "fill", input })).toThrow();
});

test("nested paths keep literal operands and expose defaulted booleans as switches", () => {
	const leaves = commandLeaves(commandDescriptions);
	for (const [path, flag] of [
		["cookies set", "--http-only"],
		["storage local clear", "--dry-run"],
		["storage session get", "--values"],
	] as const) {
		const usage = leaves.find((c) => c.name === path)?.usage;
		expect(usage).toContain(`[${flag}]`);
	}
	const origin = "https://example.test";
	const input = commandCall([
		"storage",
		"local",
		"set",
		"--origin",
		origin,
		"--",
		"clear",
		"--origin",
	]);
	expect(input).toEqual({
		command: "storage local set",
		input: { key: "clear", value: "--origin", origin },
	});
	expect(commandOperands(input).args).toEqual([
		"local",
		"set",
		"--origin",
		origin,
		"--",
		"clear",
		"--origin",
	]);
	for (const argv of [
		["network", "har"],
		["network", "har", "stop", "file", "extra"],
		["network", "requests", "--method", "GET", "--method", "POST"],
		["storage", "session", "clear", "--origin", origin, "--origin", origin],
		["cookies", "set", "name", "value", "--http-only", "--http-only"],
	])
		expect(() => commandCall(argv)).toThrow();
});
