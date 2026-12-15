import { expect, test } from "bun:test";
import { indexCommands, matchCommand } from "@boathook/plugin-sdk";
import { z } from "incur";
import { local } from "../../apps/cli/src/cli/local.ts";
import {
	commandCall,
	commandOperands,
} from "../../packages/core/src/commands/call.ts";
import { commandDescriptions } from "../../packages/core/src/commands/catalog.ts";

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
	const names = commandDescriptions.flatMap((group) =>
		group.actions
			? Object.values(group.actions).map((c) => c.name)
			: [group.name],
	);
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
		[["snapshot", "-i"], "snapshot", { inclusive: true }],
		[["wait", "delay", "250"], "wait delay", { ms: "250" }],
		[["flow", "run", "list"], "flow run", { target: "list" }],
		[
			["fill", "--name", "Email", "--", "--example"],
			"fill",
			{ name: "Email", value: ["--example"] },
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
