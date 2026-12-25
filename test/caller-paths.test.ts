import { expect, test } from "bun:test";
import { callerPath, definePlugin } from "@boathook/plugin-sdk";
import { describePlugin } from "@boathook/plugin-sdk/manifest";
import { z } from "zod";
import { commandCall, readOperands } from "../apps/cli/src/cli/operands.ts";
import {
	bindFields,
	commandOperands,
} from "../packages/core/src/commands/call.ts";
import { parsedSessionCommand } from "../packages/core/src/commands/definitions/definition.ts";
import { prepareCli } from "./support/commands.ts";

test("named plugin schemas preserve caller paths in flattened input", async () => {
	const file = callerPath().meta({ id: "File/Path~Test" });
	const args = z.object({
		label: z.string(),
		files: z.array(file).meta({ id: "FileListTest" }),
	});
	const flags = z
		.object({ outputFile: file.optional(), verbose: z.boolean().optional() })
		.meta({ id: "FileFlagsTest" });
	const plugin = definePlugin({
		name: "named-files",
		version: "1.0.0",
		create: ({ command }) => ({
			commands: [
				command.session({
					name: "read",
					summary: "Read files",
					args,
					flags,
					run: ({ input }) => input,
				}),
			],
		}),
	});
	const instance = plugin.create();
	const [read] = instance.commands ?? [];
	if (read?.scope !== "session") throw new Error("Expected a session command");
	const manifest = describePlugin(plugin, instance);
	const { args: argv } = commandOperands(
		commandCall(
			[
				"plugin",
				manifest.id,
				"read",
				"--verbose",
				"./label",
				"a",
				"b",
				"--output-file=out",
			],
			manifest,
		),
		manifest,
		"/caller",
	);
	expect(
		await read.prepare(argv)({
			config: { current: undefined, change: () => Symbol() },
			execution: {
				signal: new AbortController().signal,
				remainingMs: () => undefined,
			},
		}),
	).toEqual({
		label: "./label",
		files: ["/caller/a", "/caller/b"],
		outputFile: "/caller/out",
		verbose: true,
	});
});

test("parsed commands pass variadic operands to handlers and reject excess fixed operands", async () => {
	const args = z.object({
		prefix: z.string(),
		files: z.array(callerPath()).min(1).optional(),
	});
	const command = parsedSessionCommand({
		description: "Read files",
		args,
		run: ({ input }) => ({
			ok: true,
			data: input.args.files?.join(",") ?? "empty",
		}),
	});
	for (const [argv, result] of [
		[["group", "a", "b"], "a,b"],
		[["group"], "empty"],
	] as const) {
		const prepared = prepareCli(command, "read", [...argv]);
		expect(prepared.ok).toBe(true);
		if (prepared.ok)
			expect(await prepared.run({} as never)).toEqual({
				ok: true,
				data: result,
			});
	}
	const fixed = parsedSessionCommand({
		description: "Read one file",
		args: z.object({ file: callerPath() }),
		run: () => ({ ok: true, data: "" }),
	});
	expect(prepareCli(fixed, "read-one", ["a", "b"])).toMatchObject({
		ok: false,
		code: "INVALID_ARGUMENTS",
	});
});

test("plugin path metadata follows the action even with flags before it", () => {
	const input = {
		plugin: true,
		args: z.toJSONSchema(
			z.object({
				action: z.string(),
				files: z.array(callerPath("import").nullable()),
			}),
		),
		flags: z.toJSONSchema(
			z.object({
				outputFile: callerPath("import").nullable(),
				label: z.string(),
			}),
		),
	};
	const argv = ["--output-file=out", "--label", "./tag", "import", "./a", "b"];
	const contract = {
		name: "custom read",
		schema: { args: input.args, options: input.flags },
	};
	for (const action of ["import", "list"]) {
		const { input: fields } = readOperands(
			contract,
			argv.map((arg) => (arg === "import" ? action : arg)),
		);
		expect(bindFields(contract, fields, "/caller")).toEqual({
			args: {
				action,
				files: action === "import" ? ["/caller/a", "/caller/b"] : ["./a", "b"],
			},
			options: {
				label: "./tag",
				outputFile: action === "import" ? "/caller/out" : "out",
			},
		});
	}
});

test("only path-valued operands use the caller directory", () => {
	const fields = (...argv: string[]) =>
		commandOperands(commandCall(argv), undefined, "/caller").fields;
	expect(fields("trace", "view", "--port", "3000", "test.zip")).toEqual({
		args: { target: "/caller/test.zip" },
		options: { port: "3000" },
	});
	expect(
		Object.values(fields("upload", "@e7", "a.txt", "b c.txt", "/tmp/d").args),
	).toEqual(["@e7", ["/caller/a.txt", "/caller/b c.txt", "/tmp/d"]]);
});

test("an explicit no-prefixed plugin option cannot be mistaken for a negation", async () => {
	const plugin = definePlugin({
		name: "flags",
		version: "1.0.0",
		create: ({ command }) => ({
			commands: [
				command.session({
					name: "read",
					summary: "Read flags",
					flags: z.object({ noCache: z.boolean(), cache: z.boolean() }),
					run: ({ input }) => input,
				}),
			],
		}),
	});
	const instance = plugin.create();
	const [action] = instance.commands ?? [];
	if (action?.scope !== "session") throw Error("missing fixture");
	const manifest = describePlugin(plugin, instance);
	const call = commandCall(
		["plugin", plugin.name, "read", "--no-cache", "--cache=false"],
		manifest,
	);
	expect(call.input).toEqual({ noCache: true, cache: false });
	const { args } = commandOperands(call, manifest);
	expect(await action.prepare(args)({} as never)).toEqual(call.input);
});

test("API 6 keeps literal option values, false switches and arrays at the external argv boundary", async () => {
	const plugin = definePlugin({
		name: "literal-flags",
		version: "1.0.0",
		create: ({ command }) => ({
			commands: [
				command.session({
					name: "show",
					summary: "Show inputs",
					args: z.object({ key: z.string() }),
					flags: z.object({
						name: z.string(),
						verbose: z.boolean().default(true),
						tags: z.array(z.string()),
					}),
					run: ({ input }) => input,
				}),
			],
		}),
	});
	const instance = plugin.create();
	const manifest = describePlugin(plugin, instance);
	const [show] = instance.commands ?? [];
	if (show?.scope !== "session") throw Error("missing fixture");
	const stdin = commandCall(
		["plugin", plugin.name, "show", "--name=demo", "--tags=a", "-"],
		manifest,
	);
	const { args: stdinArgs } = commandOperands(stdin, manifest);
	expect(stdinArgs).not.toContain("--");
	expect(await show.prepare(stdinArgs)({} as never)).toEqual({
		key: "-",
		name: "demo",
		tags: ["a"],
		verbose: true,
	});
	for (const flag of ["--verbose=false", "--no-verbose"]) {
		const call = commandCall(
			[
				"plugin",
				plugin.name,
				"show",
				flag,
				"--name=demo",
				"--tags=--one",
				"--tags=two",
				"--",
				"--verbose",
			],
			manifest,
		);
		const { args } = commandOperands(call, manifest);
		expect(await show.prepare(args)({} as never)).toEqual({
			key: "--verbose",
			name: "demo",
			tags: ["--one", "two"],
			verbose: false,
		});
	}
	for (const name of ["Save", "", "--help", "--name=x"]) {
		const input = { key: "demo", name, verbose: false, tags: ["a", "--b"] };
		const { args } = commandOperands(
			{ command: "plugin literal-flags show", input },
			manifest,
		);
		expect(await show.prepare(args)({} as never)).toEqual(input);
	}
});
