import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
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

export async function checkFlowInventory({ command, scratch }: Harness) {
	const name = "flow-inventory";
	const project = await mkdtemp(join(scratch, "flow-inventory-"));
	const state = join(project, "state");
	const projectFlows = join(project, "flows");
	const globalFlows = join(state, "flows");
	const env = { BOATHOOK_STATE_DIR: state };
	const invoke = (args: string[]) => command(args, undefined, project, env);
	const checked = async (args: string[], expected = 0) => {
		const result = await invoke(args);
		assert.equal(result.code, expected, JSON.stringify({ args, ...result }));
		return result.out;
	};
	const json = async (args: string[], expected = 0) =>
		JSON.parse(await checked(["--json", "--session", name, ...args], expected));

	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch() {
			return new Response('<title>Flow fixture</title><input id="field">', {
				headers: { "Content-Type": "text/html" },
			});
		},
	});
	try {
		await checked(["session", "start", name, "--url", server.url.href]);
		await mkdir(projectFlows, { recursive: true });
		await mkdir(globalFlows, { recursive: true });
		const field = 'document.querySelector("#field").value';
		const fill = (value: string) => ({
			command: "fill",
			input: { selector: "#field", value },
		});
		const read = { command: "eval", input: { expression: field } };
		const literal = "literal $HOME *.jpg $(printf expanded) | & ;";
		const sequence = join(project, "sequence.json");
		await Bun.write(
			sequence,
			JSON.stringify({
				steps: [
					fill(literal),
					{
						command: "eval",
						input: { expression: 'throw new Error("step error")' },
					},
					fill("later"),
					read,
				],
			}),
		);
		const run = ["flow", "run", sequence];
		const stopped = await json(run, 1);
		assert.equal(stopped.error.code, "FLOW_FAILED");
		assert.equal(stopped.data.stoppedEarly, true);
		assert.deepEqual(
			stopped.data.steps.map((step: { passed: boolean }) => step.passed),
			[true, false],
		);
		assert.equal((await json(["eval", field])).data.text, literal);
		const continued = await json(
			[
				"--content-boundaries",
				"--max-output",
				"2",
				...run,
				"--continue-on-error",
			],
			1,
		);
		assert.equal(continued.output.atomic, true);
		assert.equal(continued.data, undefined);
		assert.doesNotMatch(continued.error.message, /step error/);
		const original = await json(
			["output", "read", continued.output.next.token],
			1,
		);
		assert.equal(original.data.stoppedEarly, false);
		assert.deepEqual(
			original.data.steps.map((step: { passed: boolean }) => step.passed),
			[true, false, true, true],
		);
		assert.equal(
			original.data.steps[1].response.content[0].origin,
			server.url.origin,
		);
		assert.equal(original.data.steps[3].response.data, "later");
		const pageFlow = {
			description: "Project flow",
			variables: ["value"],
			steps: [fill("{{value}}"), read, { command: "screenshot take" }],
		};
		await Promise.all([
			Bun.write(join(projectFlows, "check.json"), JSON.stringify(pageFlow)),
			Bun.write(
				join(globalFlows, "check.json"),
				JSON.stringify({ steps: [{ command: "title" }] }),
			),
		]);
		const inventory = (await json(["flow", "list"])).data;
		assert.equal(inventory.length, 1);
		assert.equal(inventory[0].name, "check");
		assert.equal(
			await realpath(inventory[0].path),
			await realpath(join(projectFlows, "check.json")),
		);
		assert.deepEqual(inventory[0].variables, ["value"]);
		const shared = (await json(["flow", "list", "--shared"])).data;
		assert.equal(shared.length, 1);
		assert.equal(
			await realpath(shared[0].path),
			await realpath(join(globalFlows, "check.json")),
		);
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
		assert.equal(flow.data.steps[1].response.data, "Flow value");
		assert.match(flow.attachments[0].contentType, /^image\//);
		console.log(
			"PASS: Flow inventory, priority, variables, attachments, failure stop, continuation and bounded step reports",
		);
	} finally {
		await invoke(["session", "stop", name]);
		await invoke(["session", "remove", name, "--yes"]);
		server.stop(true);
		await rm(project, { recursive: true, force: true });
	}
}
