import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";

type Harness = {
	command: (
		args: string[],
		stdin?: string,
		cwd?: string,
		envOverrides?: Record<string, string>,
	) => Promise<{ code: number; out: string; err: string }>;
	scratch: string;
};

export async function checkBatch({ command, scratch }: Harness) {
	const name = "batch";
	const project = await mkdtemp(join(scratch, "batch-"));
	const state = join(project, "state");
	const projectFlows = join(project, "flows");
	const globalFlows = join(state, "flows");
	const env = { BOATHOOK_STATE_DIR: state };
	const invoke = (args: string[], stdin?: string) =>
		command(args, stdin, project, env);
	const checked = async (args: string[], expected = 0, stdin?: string) => {
		const result = await invoke(args, stdin);
		assert.equal(result.code, expected, JSON.stringify({ args, ...result }));
		return result.out;
	};
	const json = async (args: string[], expected = 0, stdin?: string) =>
		JSON.parse(
			await checked(["--json", "--session", name, ...args], expected, stdin),
		);
	let capturedRequests = 0;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			if (new URL(request.url).pathname === "/captured") capturedRequests++;
			return new Response('<title>Batch fixture</title><input id="field">', {
				headers: { "Content-Type": "text/html" },
			});
		},
	});
	try {
		await checked(["session", "start", name, "--url", server.url.href]);
		await mkdir(projectFlows, { recursive: true });
		await mkdir(globalFlows, { recursive: true });
		const marked = [
			"--content-boundaries",
			"--session",
			name,
			"batch",
			"--omit-command",
			"title",
			"eval 'throw new Error(\"step error\")'",
		];
		const batchText = await checked(marked, 1);
		assert.match(batchText, /^> Batch fixture$/m);
		assert.match(batchText, /^> .*step error/m);
		assert.equal(batchText.match(/step error/g)?.length, 1);
		const batchJson = JSON.parse(await checked(["--json", ...marked], 1));
		assert.equal(batchJson.data[0].content[0].origin, server.url.origin);
		assert.equal(batchJson.data[1].content[0].origin, server.url.origin);
		assert.doesNotMatch(batchJson.error.message, /step error/);
		const clipped = JSON.parse(
			await checked(["--max-output", "2", "--json", ...marked], 1),
		);
		const original = await json(
			["output", "read", clipped.output.next.token],
			1,
		);
		assert.deepEqual(original.data, batchJson.data);
		assert.equal(
			(await json(["batch", `output read ${clipped.output.next.token}`], 1))
				.error.code,
			"BATCH_FAILED",
		);

		const shellLiteral = "literal $HOME *.jpg $(printf expanded) | & ;";
		const expression = 'document.querySelector("#field").value';
		const readValue = `eval '${expression}'`;
		const fill = `fill #field '${shellLiteral}'`;
		const continued = await json(
			["batch", fill, "missing-command", readValue],
			1,
		);
		assert.equal(continued.error.code, "BATCH_FAILED");
		assert.deepEqual(continued.data[0].command, [
			"fill",
			"#field",
			shellLiteral,
		]);
		assert.deepEqual(
			continued.data.map((step: { success: boolean }) => step.success),
			[true, false, true],
			JSON.stringify(continued),
		);
		assert.match(
			JSON.stringify(continued.data[2].result),
			/\$\(printf expanded\)/,
		);
		const bailed = await json(
			[
				"batch",
				"--bail",
				"--omit-command",
				"title",
				"missing-command",
				"fill #field changed",
			],
			1,
		);
		assert.deepEqual(
			bailed.data.map((step: { index: number }) => step.index),
			[0, 1],
		);
		assert(bailed.data.every((step: object) => !("command" in step)));
		assert.match(
			JSON.stringify((await json(["eval", expression])).data),
			/literal/,
		);
		const stdin = await json(
			["batch", "--omit-command"],
			0,
			JSON.stringify([["fill", "#field", ""], ["eval", expression], ["title"]]),
		);
		assert.equal(stdin.data[1].result, "");
		assert.equal(stdin.data[2].result, "Batch fixture");
		assert.equal(
			(await json(["batch"], 2, '["title"]')).error.code,
			"INVALID_ARGUMENTS",
		);
		assert.equal((await json(["batch"], 2)).error.code, "INVALID_ARGUMENTS");
		assert.equal(
			(await json(["batch", "--bail", "--bail", "title"], 2)).error.code,
			"INVALID_ARGUMENTS",
		);
		assert.equal(
			(await json(["batch", "--input-json", '[["title"]]', "title"], 2)).error
				.code,
			"INVALID_ARGUMENTS",
		);
		assert.equal(
			(await json(["batch", "--input-json", '[["title"]]'])).data[0].result,
			"Batch fixture",
		);
		assert.equal(
			await checked(["--session", name, "batch", "--omit-command", "title"]),
			"Batch fixture",
		);
		const malformed = await json(
			["batch", "fill #field 'unclosed", "title"],
			1,
		);
		assert.match(malformed.data[0].error, /quoted string/);
		assert.equal(malformed.data[1].result, "Batch fixture");
		const nested = await json(
			["batch", "batch title", "flow run check", "title"],
			1,
		);
		assert.deepEqual(
			nested.data.map((step: { success: boolean }) => step.success),
			[false, false, true],
		);

		const pageFlow = {
			description: "Project flow",
			variables: ["value"],
			steps: [
				{
					command: "batch",
					input: { commands: ["fill #field '{{value}}'", readValue] },
				},
				{ command: "screenshot take" },
			],
		};
		const captureUrl = new URL("/captured", server.url);
		const captured = {
			version: 1,
			name: "capture",
			origin: server.url.hostname,
			startUrl: server.url.href,
			createdBy: { tool: "agent-browser", version: "0.45.1" },
			steps: [
				{
					seq: 1,
					ok: true,
					command: { action: "click", selector: "button" },
					requests: [{ id: "s1r1", method: "GET", url: captureUrl.href }],
				},
			],
		};
		await Promise.all([
			Bun.write(join(projectFlows, "check.json"), JSON.stringify(pageFlow)),
			Bun.write(
				join(globalFlows, "check.json"),
				JSON.stringify({ steps: [{ command: "title" }] }),
			),
			Bun.write(join(globalFlows, "capture.json"), JSON.stringify(captured)),
		]);
		const inventory = (await json(["flow", "list"])).data;
		assert.deepEqual(
			inventory.map(
				({
					name,
					type,
					source,
					executable,
				}: {
					name: string;
					type: string;
					source: string;
					executable: boolean;
				}) => ({ name, type, source, executable }),
			),
			[
				{
					name: "check",
					type: "page-command",
					source: "project",
					executable: true,
				},
				{
					name: "capture",
					type: "captured-request",
					source: "global",
					executable: false,
				},
			],
		);
		assert.match(
			await checked(["--session", name, "flow", "list"]),
			/captured-request, global, unsupported/,
		);
		const shared = (await json(["flow", "list", "--shared"])).data;
		assert(shared.every((row: { source: string }) => row.source === "global"));
		const dryRun = (
			await json([
				"flow",
				"run",
				"check",
				"--var",
				"value=Flow value",
				"--dry-run",
			])
		).data;
		assert.match(dryRun.text, /Flow value/);
		const flow = await json([
			"flow",
			"run",
			"check",
			"--var",
			"value=Flow value",
			"--reporter",
			"json",
		]);
		assert.equal(flow.data.steps[0].response.data[1].result, "Flow value");
		assert.match(flow.attachments[0].contentType, /^image\//);
		for (const path of ["capture", join(globalFlows, "capture.json")]) {
			const unsupported = await json(["flow", "run", path], 2);
			assert.equal(unsupported.error.code, "UNSUPPORTED_FLOW_TYPE");
		}
		assert.equal(capturedRequests, 0);
		assert.match(await checked(["help", "batch"]), /--bail.*--omit-command/);
		const catalog = JSON.parse(await checked(["--json", "--llms-full"])).data
			.commands;
		assert(catalog.some((item: { name: string }) => item.name === "batch"));
		for (const shell of ["bash", "zsh", "fish"]) {
			const completion = await command(
				["--", "boathook", "batch", "--"],
				undefined,
				project,
				{ ...env, COMPLETE: shell },
			);
			assert.equal(completion.code, 0, JSON.stringify(completion));
			assert.match(completion.out, /--bail/);
			assert.match(completion.out, /--omit-command/);
		}
		console.log(
			"PASS: batch quoting, stdin, bail, output, nested permissions, Flow inventory and shell completion",
		);
	} finally {
		await invoke(["session", "stop", name]);
		await invoke(["session", "remove", name, "--yes"]);
		server.stop(true);
		await rm(project, { recursive: true, force: true });
	}
}
