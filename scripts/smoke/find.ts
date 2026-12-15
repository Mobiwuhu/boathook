import assert from "node:assert/strict";
import { join } from "node:path";
import { type Harness, snapshotRefs } from "./targets.ts";

const locators = [
	"role",
	"text",
	"label",
	"placeholder",
	"alt",
	"title",
	"testid",
	"first",
	"last",
	"nth",
];

export async function checkFind({ run, command, sessions, scratch }: Harness) {
	const name = "find";
	const scope = ["--session", name];
	const cli = (...args: string[]) =>
		run(...scope, "--timeout", "1500", ...args);
	const data = async (...args: string[]) =>
		JSON.parse(await run("--json", ...scope, ...args)).data;
	const fail = async (...args: string[]) => {
		const result = await command([
			"--json",
			...scope,
			"--timeout",
			"1100",
			...args,
		]);
		assert.notEqual(result.code, 0, JSON.stringify({ args, ...result }));
		return result.out + result.err;
	};
	const evaluate = (expression: string) => cli("eval", expression);
	const hit = () => evaluate("document.body.dataset.hit");
	const value = async (id: string) =>
		JSON.parse(
			await evaluate(`[document.getElementById(${JSON.stringify(id)}).value]`),
		)[0];
	const find = (...args: string[]) => cli("find", ...args);
	const failFind = (...args: string[]) => fail("find", ...args);
	const fixture = Bun.file(
		new URL("../../test/fixtures/find.html", import.meta.url),
	);
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: () =>
			new Response(fixture, {
				headers: { "Content-Type": "text/html; charset=utf-8" },
			}),
	});
	sessions.add(name);
	let started = false;
	try {
		const discovery = JSON.parse(await run("--json", "--llms-full")).data;
		const entries = discovery.commands.find(
			(item: { name: string }) => item.name === "find",
		).actions;
		assert.deepEqual(Object.keys(entries).sort(), [...locators].sort());
		for (const locator of locators) {
			const help = JSON.parse(await run("--json", "help", "find", locator)).data
				.commands[0];
			assert.equal(help.name, entries[locator].name);
			assert.deepEqual(help.flags, entries[locator].flags);
			assert.match(
				help.usage,
				/\[(?:action|click\|fill\|check\|hover\|text)\] \[value\]/,
			);
			assert.deepEqual(entries[locator].schema.args.properties.action.enum, [
				"click",
				"fill",
				"check",
				"hover",
				"text",
			]);
		}
		assert.deepEqual(entries.role.flags.sort(), ["--exact", "--name"]);
		assert.deepEqual(Object.keys(entries.nth.schema.args.properties), [
			"index",
			"selector",
			"action",
			"value",
		]);
		await run("session", "start", name, "--url", server.url.href);
		started = true;
		await evaluate("document.body.dataset.hit='none'");
		for (const args of [
			["role", "button", "--exact"],
			["role", "button[invalid]", "text"],
			["role", "button", "--name", ""],
			["role", "button", "--name", "Save", "--name", "Other"],
			["text"],
			["text", "  "],
			["text", "click", "click", "extra"],
			["text", "click", "click", "extra", "overflow"],
			["text", "click", "click", "--name", "Other"],
			["text", "click", "tap"],
			["label", "User Email", "fill"],
			["label", "User Email", "fill", "unsafe", "--exact", "--exact"],
			["nth", "0.5", ".repeated"],
			["nth", "9007199254740992", ".repeated"],
		])
			assert.match(await failFind(...args), /INVALID_ARGUMENTS/);
		assert.equal(await hit(), "none");
		assert.equal(await value("email"), "Seed");

		assert.match(
			await failFind("role", "button", "click", "--name", "Save"),
			/strict mode violation/,
		);
		assert.match(
			await failFind("role", "button", "click", "--name", "save", "--exact"),
			/Timeout/,
		);
		assert.equal(await hit(), "none");
		await find("role", "BUTTON", "--name", "Save", "--exact");
		assert.equal(await hit(), "save");
		assert.equal(await evaluate("document.body.dataset.trusted"), "true");
		assert.deepEqual(
			await data("find", "role", "button", "text", "--name", "Save", "--exact"),
			{ text: "Other caption" },
		);
		assert.deepEqual(
			await data("get", "text", "#save"),
			await data("find", "role", "button", "text", "--name", "Save", "--exact"),
		);
		console.log(
			"PASS 035: role casing, accessible name, exact selection, strict ambiguity, real event and text receipt",
		);

		await find("text", "Visible match", "click", "--exact");
		assert.equal(await hit(), "visible-match");
		assert.match(
			await failFind("text", "Repeated words", "click"),
			/strict mode violation/,
		);
		assert.equal(await hit(), "visible-match");
		assert.match(await failFind("text", "visible match", "text"), /Timeout/);
		await find("text", "click");
		assert.equal(await hit(), "literal");
		assert.match(await failFind("text", "Child only", "text"), /Timeout/);
		await cli("frame", "switch", "--selector", "#child");
		await find("text", "Child only", "click", "--exact");
		assert.equal(await hit(), "child-only");
		const childSnapshot = await data("snapshot");
		const childRef = snapshotRefs(childSnapshot.nodes).find(
			(node: { name: string }) => node.name === "Child only",
		).ref;
		assert.equal(await find("first", childRef, "text"), "Child only");
		assert.match(await failFind("testid", "two", "text"), /Timeout/);
		await cli("frame", "main");
		assert.equal(await hit(), "literal");
		console.log(
			"PASS 036: visible text, action words as operands, duplicate rejection and selected child frame",
		);

		assert.match(
			await failFind("label", "User Email", "fill", "unsafe"),
			/strict mode violation/,
		);
		assert.match(await failFind("label", "Seed", "text"), /Timeout/);
		assert.equal(await value("email"), "Seed");
		assert.deepEqual(
			await data("find", "label", "User Email", "fill", "alice", "--exact"),
			{ requestedLength: 5, actualLength: 5 },
		);
		assert.equal(await value("email"), "alice");
		await find("label", "User Email", "fill", "", "--exact");
		assert.equal(await value("email"), "");
		await find("label", "User Email", "fill", "--exact", "--", "--literal");
		assert.equal(await value("email"), "--literal");
		await find("label", "Allow updates", "check");
		await find("label", "Allow updates", "check");
		assert.equal(
			await evaluate("document.getElementById('consent').checked"),
			"true",
		);
		assert.equal(
			await evaluate("document.getElementById('consent').dataset.clicks"),
			"1",
		);
		console.log(
			"PASS 037: associated label, empty input, fill receipt and idempotent check",
		);

		await find("placeholder", "Search here", "fill", "query");
		await find("placeholder", "Search here", "fill", "again", "--exact");
		assert.equal(await value("search"), "again");
		assert.match(await failFind("placeholder", "Search", "text"), /Timeout/);
		console.log(
			"PASS 038: placeholder attribute survives edits and matches the whole value",
		);

		await find("alt", "Company Logo", "click");
		assert.equal(await hit(), "logo");
		await evaluate(
			"document.getElementById('logo-variant').alt='Company Logo'",
		);
		assert.match(
			await failFind("alt", "Company Logo", "click", "--exact"),
			/strict mode violation/,
		);
		assert.equal(await hit(), "logo");
		console.log(
			"PASS 039: alt attribute matches a unique image and duplicate images are rejected",
		);

		await find("title", "Custom Tooltip", "hover", "--exact");
		assert.equal(await evaluate("document.body.dataset.hover"), "tooltip");
		assert.equal(await find("title", "Custom Tooltip", "text"), "Caption");
		assert.match(
			await failFind("title", "Finder page title", "text"),
			/Timeout/,
		);
		console.log(
			"PASS 040: title attribute, pointer event and distinction from document title",
		);

		await evaluate("document.body.prepend(document.getElementById('two'))");
		await find("testid", "two", "click");
		await find("testid", "two", "click", "--exact");
		assert.equal(await hit(), "two");
		assert.match(await failFind("testid", "tw", "text"), /Timeout/);
		await evaluate("document.getElementById('one').dataset.testid='two'");
		assert.match(
			await failFind("testid", "two", "click"),
			/strict mode violation/,
		);
		assert.equal(await hit(), "two");
		console.log(
			"PASS 041: exact test ID follows reordered element; duplicate IDs are rejected",
		);

		await find("first", ".repeated", "click");
		assert.equal(await hit(), "repeated-first");
		await find("nth", "1", ".repeated", "hover");
		assert.equal(
			await evaluate("document.body.dataset.hover"),
			"repeated-second",
		);
		assert.equal(
			await find("nth", "-2", ".repeated", "text"),
			"Repeated words",
		);
		assert.match(await failFind("nth", "2", ".repeated", "click"), /Timeout/);
		assert.match(await failFind("nth", "-3", ".repeated", "text"), /Timeout/);
		assert.match(await failFind("last", "[", "text"), /selector|token/i);
		assert.equal(await find("last", "#two", "text"), "Second item");
		await find("last", ".repeated", "click");
		assert.equal(await hit(), "repeated-second");
		await evaluate(
			"document.getElementById('repeated-second').before(document.getElementById('repeated-first'))",
		);
		const current = await data("snapshot");
		const save = snapshotRefs(current.nodes).find(
			(node) => node.name === "Save" && node.role === "button",
		)?.ref;
		assert.ok(save);
		const read = await data("--observe", "find", "first", save, "text");
		assert.equal(read.text, "Other caption");
		assert.equal(
			read.text,
			await cli(
				"--snapshot-id",
				current.snapshotId,
				"find",
				"nth",
				"0",
				save,
				"text",
			),
		);
		assert.equal(read.observation, undefined);
		await cli(
			"--snapshot-id",
			current.snapshotId,
			"find",
			"nth",
			"0",
			save,
			"click",
		);
		assert.equal(await hit(), "save");
		await evaluate(
			"document.getElementById('save').replaceWith(document.getElementById('save').cloneNode(true))",
		);
		assert.match(await failFind("first", save, "click"), /stale|replaced/i);
		await evaluate(
			"document.getElementById('repeated-first').before(document.getElementById('repeated-second'))",
		);
		await find("last", ".repeated");
		assert.equal(await hit(), "repeated-first");
		console.log(
			"PASS 043/044: zero-based and negative positions, final matches after reordering, CSS errors and reference identity",
		);

		const flow = join(scratch, "find.json");
		await Bun.write(
			flow,
			JSON.stringify({
				steps: [
					{
						command: "find label",
						input: {
							label: "User Email",
							action: "fill",
							value: "flow",
							exact: true,
						},
					},
					{
						command: "find nth",
						input: { index: 1, selector: ".repeated", action: "hover" },
					},
					{
						command: "find role",
						input: {
							role: "button",
							name: "Save",
							action: "text",
							exact: true,
						},
					},
				],
			}),
		);
		const report = await data("flow", "run", flow);
		assert.equal(await value("email"), "flow");
		assert.equal(
			await evaluate("document.body.dataset.hover"),
			"repeated-first",
		);
		assert.deepEqual(report.steps[2].response.data, { text: "Other caption" });
		console.log(
			"PASS: find help and JSON discovery, malformed inputs and equivalent Flow steps",
		);
	} finally {
		server.stop(true);
		if (started) {
			await run("session", "stop", name);
			await run("session", "remove", name, "--yes");
			sessions.delete(name);
		}
	}
}
