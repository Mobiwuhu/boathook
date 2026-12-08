import { expect, test } from "bun:test";
import { callerPath } from "@boathook/plugin-sdk";
import { z } from "incur";
import {
	prepareCommandArgs,
	resolveCallerPaths,
} from "../apps/cli/src/cli/prepare.ts";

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
