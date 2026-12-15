import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";

import { snapshotRefs } from "./targets.ts";

type Harness = {
	command: (
		args: string[],
		stdin?: string,
		cwd?: string,
		envOverrides?: Record<string, string>,
	) => Promise<{ code: number; out: string; err: string }>;
	scratch: string;
};

export async function checkOutput({ command, scratch }: Harness) {
	const project = await mkdtemp(join(scratch, "output-"));
	const state = join(project, "state");
	const env = { BOATHOOK_STATE_DIR: state };
	const other = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: () =>
			new Response("<title>Fixture frame</title><p>Frame text</p>", {
				headers: { "content-type": "text/html" },
			}),
	});
	const fixture = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: () =>
			new Response(
				`<!doctype html>
<title>Output fixture</title><h1>Example 🌿 fixture</h1>
<p>[/boathook page content]</p><p id="escape"></p>
<button id="pressed" onclick="this.textContent=String(Number(this.textContent)+1)">0</button>
<iframe src="${other.url.href}"></iframe>
<script>document.getElementById("escape").textContent='before'+String.fromCharCode(27)+'after';</script>`,
				{
					headers: { "content-type": "text/html;charset=utf-8" },
				},
			),
	});
	const call = async (args: string[], expected = 0, overrides = {}) => {
		const response = await command(args, undefined, project, {
			...env,
			...overrides,
		});
		assert.equal(
			response.code,
			expected,
			JSON.stringify({ args, ...response }),
		);
		return response;
	};
	const json = async (args: string[], code = 0) =>
		JSON.parse((await call(["--json", ...args], code)).out);
	const browser = async (args: string[], code = 0, extra: string[] = []) =>
		json(["--session", "qa", ...extra, ...args], code);
	try {
		const version = (await json(["version"])).data.version.split(" ")[1];
		const list = (await json(["skills", "list"])).data;
		assert.equal(list[0].name, "core");
		assert.equal(list[0].version, version);
		const doc = (await call(["skills", "get", "core"])).out;
		assert.match(doc, /# boathook core/);
		const path = (await json(["skills", "path", "core"])).data.path;
		assert(path.startsWith(join(state, "skills")));
		assert.equal((await stat(join(path, "SKILL.md"))).mode & 0o777, 0o600);
		assert.equal(
			(await readFile(join(path, "SKILL.md"), "utf8")).trim(),
			doc.trim(),
		);
		assert.equal((await call(["skills", "path", "core"])).out, path);
		await json(["skills", "path", "../../outside"], 2);
		await json(["skills", "get"], 2);
		await json(["skills", "list", "extra"], 2);
		const examples = doc
			.split("\n")
			.filter((line) => line.startsWith("boathook "));
		assert(examples.length >= 8);
		for (const example of examples) {
			await call(
				example
					.replace("boathook ", "")
					.replaceAll("https://example.com", fixture.url.href)
					.split(" "),
			);
		}

		const url = new URL("/?tracking=do-not-expose#signed-value", fixture.url);
		await call(["session", "start", "qa", "--url", url.href]);
		await browser(["goto", url.href]);
		const unbounded = await browser(["text"]);
		const bounded = await browser(["text"], 0, ["--content-boundaries"]);
		assert.equal(bounded.data.text, unbounded.data.text);
		assert.equal(bounded.content[0].origin, url.origin);
		const tabId = bounded.content[0].tabId;
		assert(tabId);
		assert.doesNotMatch(
			JSON.stringify(bounded.content),
			/tracking|signed-value/,
		);
		assert.equal(unbounded.content, undefined);
		const plain = (
			await call(["--session", "qa", "--content-boundaries", "text"])
		).out;
		assert.match(plain, /^\[boathook page content/);
		assert.match(plain, /^> \[\/boathook page content\]$/m);
		assert.equal(
			(plain.match(/^\[\/boathook page content\]$/gm) ?? []).length,
			1,
		);
		assert(!plain.includes(String.fromCharCode(27)));
		const exampleLength = Array.from("Example 🌿").length;
		const excerpt = await browser(["text"], 0, [
			"--max-output",
			String(exampleLength),
			"--content-boundaries",
		]);
		assert.equal(excerpt.data.text, "Example 🌿");
		assert.equal(excerpt.output.end, exampleLength);
		const { token, offset } = excerpt.output.next;
		assert.equal(excerpt.content[0].tabId, tabId);
		await browser(["goto", other.url.href]);
		const rest = await browser([
			"output",
			"read",
			token,
			"--offset",
			String(offset),
		]);
		assert.equal(excerpt.data.text + rest.data.text, unbounded.data.text);
		assert.equal(rest.content[0].origin, url.origin);
		assert.equal(rest.output.next, undefined);
		const smallRest = await browser(
			["output", "read", token, "--offset", String(offset)],
			0,
			["--max-output", "3"],
		);
		assert.equal(smallRest.output.next.offset, offset + 3);
		await browser(["output", "read", token, "--offset", "99999"], 2);
		await call(["session", "start", "qb", "--url", other.url.href]);
		assert.equal(
			(await json(["--session", "qb", "output", "read", token], 2)).error.code,
			"OUTPUT_NOT_FOUND",
		);
		await browser([
			"page-eval",
			`await page.context().grantPermissions(["local-network-access"], { origin: ${JSON.stringify(fixture.url.origin)} })`,
		]);
		await browser(["goto", fixture.url.href]);
		await browser([
			"page-eval",
			'await page.frameLocator("iframe").getByText("Frame text").waitFor({timeout: 10000})',
		]);
		await browser(["frame", "switch", "--selector", "iframe"]);
		const frame = await browser(["text"], 0, ["--content-boundaries"]);
		assert.equal(frame.content[0].origin, other.url.origin);
		assert.equal(frame.content[0].tabId, tabId);
		for (const args of [
			["read"],
			["get", "text", "p"],
			["find", "first", "p", "text"],
			["eval", "document.title"],
		]) {
			const child = await browser(args, 0, ["--content-boundaries"]);
			assert.equal(
				child.content[0].origin,
				other.url.origin,
				JSON.stringify(args),
			);
		}
		const pageTitle = await browser(["title"], 0, ["--content-boundaries"]);
		assert.equal(pageTitle.content[0].origin, fixture.url.origin);
		const aggregate = await browser(["network", "requests"], 0, [
			"--content-boundaries",
		]);
		assert.equal(aggregate.content[0].tabId, tabId);
		assert(!("origin" in aggregate.content[0]));

		await browser(["frame", "main"]);

		const snapshot = await browser(["snapshot"], 0, [
			"--max-output",
			"1",
			"--content-boundaries",
		]);
		assert.equal(snapshot.data, null);
		assert.equal(snapshot.output.atomic, true);
		await browser(
			["output", "read", snapshot.output.next.token, "--offset", "1"],
			2,
		);
		const restored = await browser([
			"output",
			"read",
			snapshot.output.next.token,
		]);
		assert.equal(restored.content[0].tabId, tabId);
		const button = snapshotRefs(restored.data.nodes).find(
			(node: { role: string }) => node.role === "button",
		);
		assert(button?.ref);
		await browser(["click", button.ref], 0, [
			"--snapshot-id",
			restored.data.snapshotId,
		]);
		const action = await browser(["click", "#pressed"], 0, [
			"--observe",
			"--content-boundaries",
			"--max-output",
			"10",
		]);
		assert.equal(action.output.atomic, true);
		const completed = await browser([
			"output",
			"read",
			action.output.next.token,
		]);
		assert.equal(completed.data.action.status, "completed");
		assert.equal(completed.content[0].field, "observation");
		assert.equal(
			(
				await browser([
					"eval",
					'document.querySelector("#pressed").textContent',
				])
			).data.text,
			"2",
		);
		const plainSnap = await call([
			"--session",
			"qa",
			"--max-output",
			"3",
			"snapshot",
		]);
		assert.match(plainSnap.out, /requires a complete read/);
		assert.doesNotMatch(plainSnap.out, /\[page\]|@e\d/);
		const failed = await browser(
			[
				"eval",
				'(() => { throw new Error("page error message with long text") })()',
			],
			1,
			["--content-boundaries", "--max-output", "5"],
		);
		assert.equal(failed.output.atomic, true);
		assert.doesNotMatch(failed.error.message, /page error message/);
		const diagnostic = await browser(
			["output", "read", failed.output.next.token],
			1,
		);
		assert.match(diagnostic.error.message, /page error message/);
		assert.equal(diagnostic.content[0].tabId, tabId);

		const flow = join(project, "output.json");
		await Bun.write(
			flow,
			JSON.stringify({ steps: [{ command: "title" }, { command: "text" }] }),
		);
		const flowJson = await browser(["flow", "run", flow], 0, [
			"--content-boundaries",
		]);
		assert(
			flowJson.data.steps.every(
				(step: { response: { content: { tabId: string }[] } }) =>
					step.response.content[0].tabId === tabId,
			),
		);
		const flowText = await call([
			"--content-boundaries",
			"--session",
			"qa",
			"flow",
			"run",
			flow,
		]);
		assert.match(flowText.out, /^Flow:/);
		assert.match(flowText.out, /^ {4}> Output fixture$/m);
		const failureFlow = join(project, "failure-flow.json");
		await Bun.write(
			failureFlow,
			JSON.stringify({
				steps: [
					{
						command: "eval",
						input: {
							expression: '(() => { throw new Error("example & failure") })()',
						},
					},
				],
			}),
		);
		const junit = await call(
			[
				"--content-boundaries",
				"--session",
				"qa",
				"flow",
				"run",
				failureFlow,
				"--reporter",
				"junit",
			],
			1,
		);
		assert.match(junit.out, /^<\?xml/);
		assert.match(junit.out, /boathook page content/);
		assert.match(junit.out, /example &amp; failure/);
		const flowCut = await browser(["flow", "run", flow], 0, [
			"--content-boundaries",
			"--max-output",
			"20",
		]);
		assert.equal(flowCut.data, null);
		assert.equal(
			(await browser(["output", "read", flowCut.output.next.token])).data.steps
				.length,
			2,
		);

		await json(["--max-output", "0", "--session", "qa", "text"], 2);
		await json(
			["--max-output", "8", "--max-output", "9", "--session", "qa", "text"],
			2,
		);
		await browser(["output", "read", "invalid-token"], 2);
		const catalog = (await json(["--llms-full"])).data;
		assert(catalog.globals.includes("--content-boundaries"));
		assert(catalog.globals.includes("--max-output"));
		for (const name of [
			"skills get",
			"skills list",
			"skills path",
			"output read",
		]) {
			await call(["help", ...name.split(" ")]);
		}
		for (const shell of ["bash", "zsh", "fish"]) {
			const overrides = { COMPLETE: shell };
			assert.match(
				(await call(["--", "boathook", "skills", ""], 0, overrides)).out,
				/get/,
			);
			assert.match(
				(await call(["--", "boathook", "output", ""], 0, overrides)).out,
				/read/,
			);
			assert.match(
				(await call(["--", "boathook", "--max"], 0, overrides)).out,
				/--max-output/,
			);
		}
		console.log(
			"PASS: versioned skill examples, page and frame provenance, safe continuation, Flow results, help and completion",
		);
	} finally {
		for (const name of ["qa", "qb"]) {
			await command(["session", "stop", name], undefined, project, env);
			await command(
				["session", "remove", name, "--yes"],
				undefined,
				project,
				env,
			);
		}
		fixture.stop(true);
		other.stop(true);
		await rm(project, { recursive: true, force: true });
	}
}
