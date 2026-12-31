import { expect, test } from "bun:test";
import {
	indexCommands,
	matchCommand,
	parseCommandInput,
} from "@boathook/plugin-sdk";
import { z } from "zod";
import { commandFlags, commandHelp } from "../../apps/cli/src/cli/discovery.ts";
import { local } from "../../apps/cli/src/cli/local.ts";
import { commandCall, readOperands } from "../../apps/cli/src/cli/operands.ts";
import {
	commandOperands,
	timingsForCommand,
} from "../../packages/core/src/commands/call.ts";
import {
	commandDescriptions,
	commandLeaves,
	describe,
	selectBuiltinCommand,
} from "../../packages/core/src/commands/catalog.ts";
import {
	parsedContextCommand,
	parsedPageCommand,
} from "../../packages/core/src/commands/definitions/definition.ts";
import { jsonResponse } from "../../packages/core/src/ipc/result.ts";

test("defaulted selectors keep terminal validation, scheduling and the handler on the same target", () => {
	const options = z.object({ allPages: z.boolean().default(true) });
	const change = parsedContextCommand({
		description: "Apply to every tab by default",
		options,
		target: { field: "allPages", present: "session", absent: "page" },
		run: ({ input }) => jsonResponse(input.options.allPages),
	});
	const contract = describe("example", change);
	const selected = { tab: "edit" };
	expect(commandFlags(contract, selected)).toEqual(["--no-all-pages"]);
	expect(commandFlags(contract, {})).toEqual(["--all-pages", "--no-all-pages"]);
	expect(() => readOperands(contract, [], selected)).toThrow();
	expect(() => readOperands(contract, ["--all-pages"], selected)).toThrow();
	expect(readOperands(contract, ["--no-all-pages"], selected).input).toEqual({
		allPages: false,
	});
	const page = parsedPageCommand({
		description: "Take exclusive access by default",
		behavior: { effect: "change" },
		access: { field: "allPages", present: "exclusive" },
		options,
		run: () => jsonResponse(true),
	});
	const pageContract = describe("example", page);
	expect(commandFlags(pageContract, selected)).toEqual([
		"--all-pages",
		"--no-all-pages",
	]);
	expect(commandHelp(pageContract)).toMatch(/default|默认/);
	for (const flags of [{}, { allPages: true }, { allPages: false }]) {
		const fields = { args: {}, options: flags };
		const exclusive = flags.allPages !== false;
		expect(change.prepare("example", fields)).toMatchObject({
			ok: true,
			target: exclusive ? "session" : "page",
		});
		expect(page.prepare("example", fields)).toMatchObject({
			ok: true,
			access: exclusive ? "exclusive" : undefined,
		});
	}
});

test("a declared negative name keeps its meaning when completing a default-on selector", () => {
	const command = parsedContextCommand({
		description: "Choose all tabs or one tab",
		options: z.object({
			all: z.boolean().default(true),
			noAll: z.boolean().optional(),
		}),
		target: { field: "all", present: "session", absent: "page" },
		run: ({ input }) => jsonResponse(input.options),
	});
	const contract = describe("example", command);
	const selected = { tab: "edit" };
	expect(commandFlags(contract, selected)).toEqual(["--no-all", "--all=false"]);
	expect(() => readOperands(contract, ["--no-all"], selected)).toThrow();
	expect(
		readOperands(contract, ["--all=false", "--no-all"], selected).input,
	).toEqual({
		all: false,
		noAll: true,
	});
});

test("a planned context operation gets exclusive admission without a second flag rule", () => {
	const command = parsedPageCommand({
		description: "Run on a page or use the whole context",
		behavior: { effect: "evaluate" },
		options: z.object({ script: z.boolean().optional() }),
		access: { field: "script", present: "context" },
		run: () => jsonResponse(true),
	});
	expect(describe("example", command)).toMatchObject({
		scope: "page",
		sessionWhen: "script",
	});
	for (const script of [false, true]) {
		const prepared = command.prepare("example", {
			args: {},
			options: { script },
		});
		expect(prepared).toMatchObject({
			ok: true,
			access: script ? "context" : undefined,
		});
	}
});

test("new groups use complete paths and stop matching at a leaf", async () => {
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
	expect(await match?.command.execute(match.argv)).toBe("list");
	await expect(action.execute(["one", "two"])).rejects.toThrow();
	for (const names of [
		["tab", "tab close"],
		["tab close", "tab"],
		["tab close", "tab close"],
	])
		expect(() => indexCommands(names.map((name) => ({ name })))).toThrow(
			"Conflicting commands",
		);
});

test("plugin SDK collects repeated values before applying Zod once", () => {
	let calls = 0;
	const args = z.object({ action: z.string(), rest: z.array(z.string()) });
	const flags = z.object({
		itemName: z.array(z.string()).transform((values) => {
			calls++;
			return values.join(",");
		}),
		limit: z.number().int().default(2),
	});
	expect(
		parseCommandInput(
			[
				"list",
				"--item-name=--literal",
				"--itemName",
				"list",
				"--",
				"--json",
				"two words",
			],
			args,
			flags,
		),
	).toEqual({
		args: { action: "list", rest: ["--json", "two words"] },
		options: { itemName: "--literal,list", limit: 2 },
	});
	expect(calls).toBe(1);
});

test("API 6 restores numeric operands and option values before Zod transforms", () => {
	const count = z
		.number()
		.int()
		.transform((n) => n + 1);
	const args = z.object({ offset: count, label: z.string() });
	const flags = z.object({ maxCount: count });
	expect(
		parseCommandInput(["--max-count=12", "--", "-5", "007"], args, flags),
	).toEqual({
		args: { offset: -4, label: "007" },
		options: { maxCount: 13 },
	});
	for (const value of ["", " ", "bad", "1.5"]) {
		expect(() =>
			parseCommandInput(["--max-count=12", value, "ok"], args, flags),
		).toThrow();
		expect(() =>
			parseCommandInput([`--max-count=${value}`, "0", "ok"], args, flags),
		).toThrow();
	}
});

test("declared plugin options take precedence over negation in either field order", () => {
	for (const fields of [
		{ noCache: z.boolean(), cache: z.boolean() },
		{ cache: z.boolean(), noCache: z.boolean() },
	]) {
		const flags = z.object(fields);
		const argv = ["--cache=false", "--no-cache"];
		expect(parseCommandInput(argv, undefined, flags).options).toEqual({
			cache: false,
			noCache: true,
		});
	}
});

test("boolean flags distinguish a declared no prefix from negation and reject duplicate aliases", () => {
	const flags = z.object({
		noCache: z.boolean().default(false),
		useColor: z.boolean().default(true),
	});
	const read = (...argv: string[]) =>
		parseCommandInput(argv, undefined, flags).options;
	expect(read()).toEqual({ noCache: false, useColor: true });
	expect(read("--no-cache", "--no-use-color")).toEqual({
		noCache: true,
		useColor: false,
	});
	expect(read("--use-color=false").useColor).toBe(false);
	expect(() => read("--useColor", "--no-use-color")).toThrow("Repeated");
	expect(() => read("--no-cache", "--noCache")).toThrow("Repeated");
	expect(() => read("--use-color=maybe")).toThrow();
});

test("local Optique operands preserve aliases, negation and Zod transforms", async () => {
	let calls = 0;
	const action = local("sample local", {
		description: "test",
		args: z.object({ name: z.string() }),
		options: z.object({
			useColor: z.boolean().default(true),
			itemName: z.array(z.string()).transform((items) => {
				calls++;
				return items.join(",");
			}),
		}),
		run: (input) => input,
	});
	expect(
		await action.execute([
			"--itemName=--x",
			"--no-use-color",
			"demo",
			"--item-name=two",
		]),
	).toEqual({
		args: { name: "demo" },
		options: { useColor: false, itemName: "--x,two" },
	});
	expect(calls).toBe(1);
	await expect(
		action.execute(["--use-color=false", "--useColor", "demo"]),
	).rejects.toThrow(/Repeated/);
	await expect(
		action.execute(["--item-name", "--use-color", "demo"]),
	).rejects.toThrow(/requires|missing/i);
});

test("local commands opt into literal arguments and bind numbers from the same schema", async () => {
	const action = local("sample", {
		description: "test",
		syntax: "delimited",
		args: z.object({ label: z.string() }),
		options: z.object({ maxCount: z.number().int(), useColor: z.boolean() }),
		run: (input) => input,
	});
	expect(
		await action.execute([
			"--max-count",
			"-2",
			"--use-color=false",
			"--",
			"--use-color",
		]),
	).toEqual({
		args: { label: "--use-color" },
		options: { maxCount: -2, useColor: false },
	});
	await expect(
		action.execute(["--maxCount=", "--use-color", "demo"]),
	).rejects.toThrow();
});

test("one flag grammar covers declared aliases, boolean values and negation", () => {
	for (const option of [
		"--http-only=false",
		"--httpOnly=false",
		"--no-http-only",
	]) {
		const call = commandCall(["cookies", "set", "key", "v", option]);
		expect(call.input.httpOnly).toBe(false);
		expect(commandOperands(call).fields.options.httpOnly).toBe(false);
		expect(() =>
			commandCall(["cookies", "set", "key", "v", option, "--http-only"]),
		).toThrow(/Repeated/);
	}
	expect(commandCall(["snapshot", "--no-interactive"]).input.interactive).toBe(
		false,
	);
	expect(() => commandCall(["snapshot", "-i", "--no-interactive"])).toThrow(
		/Repeated/,
	);
	for (const invalid of [
		"--interactive=maybe",
		"--no-interactive=true",
		"--no-selector",
	]) {
		expect(() => commandCall(["snapshot", invalid])).toThrow();
	}
});

test("network messages and interception use named fields and resolve scripts at the caller", () => {
	const frames = commandCall([
		"network",
		"frames",
		"request",
		"--direction",
		"received",
		"--content",
		"all",
	]);
	expect(frames).toMatchObject({
		command: "network frames",
		input: { id: "request", direction: "received", content: "all" },
	});
	const rule = commandCall([
		"intercept",
		"add",
		"list",
		"--method",
		"POST",
		"--handler",
		"./mock.ts",
	]);
	expect(rule).toMatchObject({
		command: "intercept add",
		input: { pattern: "list", method: "POST", handler: "./mock.ts" },
	});
	expect(
		commandOperands(rule, undefined, "/fixture").fields.options.handler,
	).toBe("/fixture/mock.ts");
	expect(
		commandCall([
			"intercept",
			"add",
			"clear",
			"--type",
			"websocket",
			"--passthrough",
		]),
	).toMatchObject({
		command: "intercept add",
		input: { pattern: "clear", type: "websocket", passthrough: true },
	});
	expect(() =>
		commandCall([
			"intercept",
			"add",
			"**/ws",
			"--resource-type",
			"websocket",
			"--abort",
		]),
	).toThrow();
	for (const flag of ["--method", "--handler", "--type"])
		expect(() =>
			commandCall(["intercept", "add", "**/*", flag, "A", flag, "B"]),
		).toThrow(/Repeated/);
	expect(() =>
		commandCall([
			"intercept",
			"add",
			"**/ws",
			"--type",
			"websocket",
			"--passthrough",
			"--passthrough",
		]),
	).toThrow(/Repeated/);
	expect(() =>
		commandCall([
			"network",
			"frames",
			"id",
			"--content",
			"none",
			"--content",
			"all",
		]),
	).toThrow(/Repeated/);
});
test("every published browser path has a unique callable leaf", () => {
	const names = commandLeaves(commandDescriptions).map(({ name }) => name);
	expect(new Set(names).size).toBe(names.length);
	for (const leaf of commandLeaves(commandDescriptions)) {
		const [name, ...actions] = leaf.name.split(" ");
		expect(commandCall([name, ...actions]).command).toBe(leaf.name);
		const selected = selectBuiltinCommand(name, actions);
		expect(selected?.prefix).toEqual(actions);
		expect(selected?.args).toEqual([]);
		const scope = selected?.definition?.scope;
		if (scope === "page" && !leaf.name.startsWith("dialog ")) {
			const behavior = selected?.definition?.behavior;
			expect(behavior).toBeDefined();
			expect(selected?.definition?.keepsSnapshot).toBeUndefined();
			expect(leaf.usage.includes("--observe")).toBe(
				behavior?.effect === "change" ||
					behavior?.effect === "evaluate" ||
					behavior?.effect === "activate" ||
					behavior?.effect === "wait",
			);
		}
		const owner = selected?.definition;
		if (typeof owner?.access === "object") {
			expect(leaf.scope).toBe("page");
			expect(leaf.sessionWhen).toBe(owner.access.field);
			expect([
				...Object.keys(leaf.schema.args.properties),
				...Object.keys(leaf.schema.options.properties).map((name) =>
					name.replace(/^--/, ""),
				),
			]).toContain(owner.access.field);
		} else if (owner?.access) expect(leaf.scope).toBe("session");
		else expect(leaf.scope).toBe(scope === "query" ? "inspect" : scope);
		expect(leaf.target).toBeDefined();
	}
	for (const [name, scope] of [
		["run-code", "session"],
		["eval", "page"],
	]) {
		const script = commandDescriptions.find((leaf) => leaf.name === name);
		expect(script).toMatchObject({ scope, target: "page" });
		const forms = script?.usage.split("\n\n")[0].split("\n") ?? [];
		expect(forms).toHaveLength(2);
		for (const form of forms) expect(form).toStartWith("boathook [--observe]");
	}
	const network = commandDescriptions.find(({ name }) => name === "network");
	expect(network?.flags).toEqual([]);
	expect(network?.actions?.request?.flags).toEqual(["--content"]);
	expect(() =>
		commandCall(["network", "request", "1", "--status", "200"]),
	).toThrow();
});

test("terminal spelling and named input agree without smuggling options into positionals", () => {
	for (const [words, command, input] of [
		[["tab", "rename", "home"], "tab rename", { name: "home" }],
		[["gesture", "tap", "@e3"], "gesture tap", { target: "@e3" }],
		[
			["console", "--exceptions", "--clear"],
			"console",
			{ exceptions: true, clear: true },
		],
		[["snapshot", "-i"], "snapshot", { interactive: true }],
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
		[
			["fill", "--name", "Email", "--", "--example"],
			"fill",
			{ name: "Email", value: "--example" },
		],
		[
			["run-code", "--filename=demo.ts", "--", "--json", "two words"],
			"run-code",
			{ filename: "demo.ts", args: ["--json", "two words"] },
		],
	] as [string[], string, Record<string, string | boolean | string[]>][]) {
		expect(commandCall(words)).toEqual({ command, input });
		const { cmd, args, fields } = commandOperands({ command, input });
		expect([cmd, ...args].join(" ")).toBe(command);
		expect({ ...fields.args, ...fields.options }).toEqual(input);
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
	expect(
		commandCall(["wait", "--download", "--expect-max-size", "1024"]).input,
	).toEqual({ download: "", expectMaxSize: "1024" });
});

test("unknown paths and surplus operands fail at command boundaries", () => {
	for (const command of ["unknown-command", "tab unknown-action"]) {
		expect(() => commandCall(command.split(" "))).toThrow();
		expect(() => commandOperands({ command })).toThrow();
	}
	for (const args of [
		["gesture", "tap", "a", "b"],
		["console", "--exceptions", "--exceptions"],
		["console", "extra"],
	])
		expect(() => commandOperands(commandCall(args))).toThrow();
});

test("action operands keep option order separate from literal values and refs", () => {
	for (const [words, args, options] of [
		[["fill", "@e3", ""], { selector: "@e3", value: "" }, {}],
		[["fill", "#a", "--", "--name"], { selector: "#a", value: "--name" }, {}],
		[
			["select", "#a", "one", "two", "--by", "label"],
			{ selector: "#a", option: ["one", "two"] },
			{ by: "label" },
		],
		[
			["select", "#a", "--by", "value", "--", "--by"],
			{ selector: "#a", option: ["--by"] },
			{ by: "value" },
		],
	] as const)
		expect(commandOperands(commandCall([...words])).fields).toEqual({
			args,
			options,
		});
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
test("actions take one positional target or a name, with the same operands over IPC", () => {
	for (const command of [
		"click",
		"dblclick",
		"fill",
		"focus",
		"type",
		"select",
		"check",
		"uncheck",
	]) {
		const values = ["fill", "type", "select"].includes(command) ? ["x"] : [];
		const direct = commandCall([command, "@e2", ...values]);
		expect(direct.input.selector).toBe("@e2");
		expect(commandOperands(direct).fields.args).toEqual(direct.input);
		const { selector, ...rest } = direct.input;
		expect(() =>
			commandOperands({ command, input: { ...rest, ref: selector } }),
		).toThrow(/Unknown input|Missing preceding/);
		const named = commandOperands(
			commandCall([command, "--name", "Save", ...values]),
		);
		expect(named.fields).toEqual({ args: rest, options: { name: "Save" } });
		expect(() =>
			commandCall([command, "--selector", "#save", ...values]),
		).toThrow();
	}
});

test("only a literal CSS property accepts a flag-like argument without a separator", () => {
	const expected = {
		command: "get styles",
		input: { selector: "main", property: "--accent" },
	};
	for (const separator of [[], ["--"]]) {
		const call = commandCall([
			"get",
			"styles",
			"main",
			...separator,
			"--accent",
		]);
		expect(call).toEqual(expected);
		expect(commandOperands(call).fields.args).toEqual(expected.input);
	}
	expect(() => commandCall(["get", "styles", "--accent"])).toThrow();
	expect(() => commandCall(["get", "value", "main", "--accent"])).toThrow();
});

function prepareAction(call: ReturnType<typeof commandCall>) {
	const { cmd, args, fields } = commandOperands(call);
	const selected = selectBuiltinCommand(cmd, args);
	if (!selected?.definition || !fields) throw Error("Unknown command");
	const plan = selected.definition.prepare(call.command, fields);
	if (!plan.ok) throw Error(plan.error);
}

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
		expect(() => prepareAction(commandCall(words))).toThrow();
	expect(() =>
		commandOperands({
			command: "click",
			input: { selector: "@e1", extraOption: true },
		}),
	).toThrow(/Unknown input/);
	for (const input of [
		{ ref: "@e2", selector: "#x", value: "v" },
		{ ref: "@e1", value: ["a", "b"] },
		{ selector: "#x" },
	])
		expect(() => prepareAction({ command: "fill", input })).toThrow();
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
	expect(commandOperands(input).fields).toEqual({
		args: { key: "clear", value: "--origin" },
		options: { origin },
	});
	for (const argv of [
		["network", "requests", "--method", "GET", "--method", "POST"],
		["storage", "session", "clear", "--origin", origin, "--origin", origin],
		["cookies", "set", "name", "value", "--http-only", "--http-only"],
	])
		expect(() => commandCall(argv)).toThrow();
});

test("only scheduled actions with distinct execution budgets declare a timeout", () => {
	const defaults = new Map<string, number>();
	for (const { name } of commandLeaves(commandDescriptions)) {
		const [root = "", ...args] = name.split(" ");
		const ms = selectBuiltinCommand(root, args)?.definition?.defaultTimeoutMs;
		if (ms !== undefined) defaults.set(name, ms);
	}
	expect(Object.fromEntries(defaults)).toEqual({
		goto: 65_000,
		reload: 10_000,
		back: 10_000,
		forward: 10_000,
		benchmark: 60_000,
		"trace stop": 30_000,
		"video stop": 2_400_000,
	});
});

test("every command path and plugin shares queue, execution and response timing", () => {
	for (const { name: command } of [
		...commandLeaves(commandDescriptions),
		{ name: "plugin sample trace stop" },
	]) {
		const [root = "", ...actions] = command.split(" ");
		const executionMs =
			selectBuiltinCommand(root, actions)?.definition?.defaultTimeoutMs ?? 3200;
		expect(timingsForCommand({ command }, 3200)).toEqual({
			queueMs: 3200,
			executionMs,
			responseMs: 4200 + executionMs,
		});
		expect(timingsForCommand({ command, timeout: 800 }, 3200)).toEqual({
			queueMs: 800,
			executionMs: 800,
			responseMs: 2600,
		});
	}
});

test("the command tree owns caller paths", () => {
	expect(() =>
		commandCall(["run-code", "--filename", "script.ts", "extra"]),
	).toThrow();
	expect(
		commandOperands(
			commandCall([
				"run-code",
				"--filename",
				"script.ts",
				"--",
				"--input",
				"relative",
				"--",
			]),
		),
	).toEqual({
		cmd: "run-code",
		args: [],
		fields: {
			args: { args: ["--input", "relative", "--"] },
			options: { filename: "script.ts" },
		},
	});
});

test("a local leaf owns its session and timeout requirements regardless of its path", async () => {
	const query = local("sample nested query", {
		description: "read a session",
		session: "required",
		timeout: true,
		run: (_input, target) => target,
	});
	const change = local("sample nested change", {
		description: "change a session",
		session: "required",
		run: (_input, target) => target.session,
	});
	const offline = local("sample list", {
		description: "offline",
		run: () => "offline",
	});
	const target = { session: "test", timeout: 500 };
	expect(await query.execute([], target)).toEqual(target);
	expect(await change.execute([], { session: "test" })).toBe("test");
	await expect(change.execute([], target)).rejects.toMatchObject({
		code: "INVALID_ARGUMENTS",
	});
	await expect(offline.execute([], { session: "test" })).rejects.toMatchObject({
		code: "INVALID_ARGUMENTS",
	});
	for (const command of [query, change, offline])
		for (const selector of [
			{ tab: "t" },
			{ snapshotId: "s" },
			{ observe: true },
			{ inputHold: "h" },
		])
			await expect(command.execute([], selector)).rejects.toMatchObject({
				code: "INVALID_ARGUMENTS",
			});
});

test("named options preserve data through the CLI, IPC and schema validation", () => {
	for (const name of ["Save", "--help", "--", "--name=TEXT", "a=b", ""]) {
		const call = commandCall(["find", "role", "button", `--name=${name}`]);
		const expected = { command: "find role", input: { role: "button", name } };
		expect(call).toEqual(expected);
		expect(commandOperands(call).fields).toEqual({
			args: { role: "button" },
			options: { name },
		});
		if (name) prepareAction(expected);
		else expect(() => prepareAction(expected)).toThrow(/name:/);
	}
	expect(() =>
		commandCall(["find", "role", "button", "--name=a", "--name=--help"]),
	).toThrow(/Repeated/);
	expect(() => commandCall(["snapshot", "-i", "--interactive"])).toThrow(
		/Repeated/,
	);
	expect(
		commandOperands({ command: "snapshot", input: { interactive: false } })
			.fields.options,
	).toEqual({ interactive: false });
});

test("run-code keeps inline source literal and resolves only the module path", () => {
	const parse = (...args: string[]) =>
		commandOperands(commandCall(["run-code", ...args]), undefined, "/project");
	expect(
		parse(
			"async page => page.title()",
			"--input-json",
			"null",
			"--",
			"--filename",
			"value",
		).fields,
	).toEqual({
		args: { code: "async page => page.title()", args: ["--filename", "value"] },
		options: { inputJson: "null" },
	});
	expect(parse("--filename=check.ts").fields.options).toEqual({
		filename: "/project/check.ts",
	});
	expect(() => parse("--filename", "a.ts", "--filename", "b.ts")).toThrow();
	expect(() =>
		commandOperands({
			command: "run-code",
			input: { code: "x", filename: "a.ts" },
		}),
	).toThrow();
	expect(() =>
		commandOperands({ command: "run-code", input: { file: "a.ts" } }),
	).toThrow();
	expect(parse("run").fields.args).toEqual({ code: "run" });
});
