import { expect, test } from "bun:test";
import { callerPath, defineCommand, definePlugin } from "@boathook/plugin-sdk";
import { describePlugin } from "@boathook/plugin-sdk/manifest";
import { z } from "incur";
import { parsedSessionCommand } from "../packages/core/src/commands/definitions/definition.ts";
import {
	prepareCommandArgs,
	resolveCallerPaths,
} from "../packages/core/src/commands/prepare.ts";

test("named plugin schemas preserve caller paths in handler and configure input", async () => {
	const file = callerPath().meta({ id: "File/Path~Test" });
	const args = z.object({
		label: z.string(),
		files: z.array(file).meta({ id: "FileListTest" }),
	});
	const flags = z
		.object({ outputFile: file.optional(), verbose: z.boolean().optional() })
		.meta({ id: "FileFlagsTest" });
	const read = defineCommand({
		name: "read",
		summary: "Read files",
		args,
		flags,
		scope: "session",
		run: ({ input }) => input,
	});
	const save = defineCommand({
		name: "save",
		summary: "Save files",
		args,
		flags,
		configure: ({ input }) => ({ options: input, data: input }),
	});
	if (read.scope !== "session") throw new Error("Expected a session command");
	const plugin = definePlugin({
		name: "named-files",
		version: "1.0.0",
		commands: [read, save],
	});
	const expected = {
		args: { label: "./label", files: ["/caller/a", "/caller/b"] },
		options: { outputFile: "/caller/out", verbose: true },
	};
	for (const entry of describePlugin(plugin).commands) {
		const argv = resolveCallerPaths(
			["--verbose", "./label", "a", "b", "--output-file=out"],
			{ ...entry, plugin: true },
			"/caller",
		);
		if (entry.updatesConfig) {
			expect(await save.configure(argv, undefined)).toEqual({
				options: expected,
				data: expected,
			});
		} else {
			expect(
				await read.handler({
					args: argv,
					context: {} as never,
					config: null,
					request: {},
					capabilities: {},
					sessionState: {},
					options: {},
				}),
			).toMatchObject({ ok: true, data: expected });
		}
	}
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
		const prepared = command.prepare("read", [...argv]);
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
	expect(fixed.prepare("read-one", ["a", "b"])).toMatchObject({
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
	expect(resolveCallerPaths(argv, input, "/caller")).toEqual([
		"--output-file=/caller/out",
		"--label",
		"./tag",
		"import",
		"/caller/a",
		"/caller/b",
	]);
	const unmarked = argv.map((arg) => (arg === "import" ? "list" : arg));
	expect(resolveCallerPaths(unmarked, input, "/caller")).toEqual(unmarked);
});

test("only path-valued subcommand operands use the caller directory", async () => {
	const cwd = "/caller";
	expect(
		await prepareCommandArgs("flow-share", ["import", "team/flow"], cwd),
	).toEqual(["import", "/caller/team/flow"]);
	expect(
		await prepareCommandArgs("flow-share", ["install", "team/flow"], cwd),
	).toEqual(["install", "team/flow"]);
	expect(
		await prepareCommandArgs(
			"trace",
			["view", "--port", "3000", "test.zip"],
			cwd,
		),
	).toEqual(["view", "--port", "3000", "/caller/test.zip"]);
});

test("upload resolves each file and leaves its element ref alone", async () => {
	expect(
		await prepareCommandArgs(
			"upload",
			["@e7", "a.txt", "b c.txt", "/tmp/d"],
			"/caller",
		),
	).toEqual(["@e7", "/caller/a.txt", "/caller/b c.txt", "/tmp/d"]);
});
