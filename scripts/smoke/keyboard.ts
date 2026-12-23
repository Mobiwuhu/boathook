import assert from "node:assert/strict";
import { join } from "node:path";
import { type Harness, snapshotRefs } from "./targets.ts";

const markup = `<!doctype html>
<input id="name" class="duplicate" value="old" aria-label="Name">
<input id="next" class="duplicate" aria-label="Next">
<input id="disabled" disabled value="untouched">
<input id="readonly" readonly value="keep">
<input id="limited" maxlength="3">
<label id="caption" for="name">Name label</label>
<button id="button">Button</button><div id="plain">Plain</div>
<div id="editor" contenteditable="true" role="textbox" aria-label="Editor"></div>
<input id="agree" type="checkbox" aria-label="Agree">
<input id="disabled-check" type="checkbox" disabled>
<input id="radio" type="radio" checked>
<div id="custom" role="checkbox" tabindex="0" aria-checked="false" onclick="this.setAttribute('aria-checked', this.getAttribute('aria-checked') === 'false')">Custom</div>
<select id="many" multiple aria-label="Many">
  <option value="a">Same</option><option value="b">Same</option><option disabled value="z">Disabled</option><option value="a b">Space</option>
</select>
<select id="single"><option value="a">A</option><option value="b">B</option></select>
<div id="options" role="listbox" aria-multiselectable="true" aria-label="Options">
  <div id="opt-a" role="option" data-value="a" aria-selected="false" onclick="this.setAttribute('aria-selected', this.getAttribute('aria-selected') === 'false')">Same</div>
  <div id="opt-b" role="option" data-value="b" aria-selected="false" onclick="this.setAttribute('aria-selected', this.getAttribute('aria-selected') === 'false')">Same</div>
  <div id="opt-z" role="option" data-value="z" aria-disabled="true">Disabled</div>
</div>
<output hidden id="event-log">[]</output>
<script>
for (const name of ['focusin', 'keydown', 'keypress', 'beforeinput', 'input', 'keyup', 'click', 'change']) {
  document.addEventListener(name, event => {
    const log = document.getElementById('event-log');
    const events = JSON.parse(log.textContent);
    events.push([name, event.target.id, event.key ?? event.data ?? null, event.timeStamp]);
    log.textContent = JSON.stringify(events);
  });
}
</script>`;

type RecordedEvent = [
	name: string,
	id: string,
	detail: string | null,
	time: number,
];

export async function checkKeyboard({
	run,
	command,
	sessions,
	scratch,
}: Harness) {
	const name = "keyboard";
	sessions.add(name);
	const scope = ["--session", name];
	const cli = (...args: string[]) => run(...scope, ...args);
	const data = async (...args: string[]) =>
		JSON.parse(await run("--json", ...scope, ...args)).data;
	const fail = async (args: string[], pattern: RegExp, timeout = "1000") => {
		const receipt = await command([
			"--json",
			...scope,
			"--timeout",
			timeout,
			...args,
		]);
		assert.notEqual(receipt.code, 0, JSON.stringify({ args, ...receipt }));
		assert.match(receipt.out + receipt.err, pattern);
		return JSON.parse(receipt.out).error;
	};
	const evaluate = async (expression: string) =>
		(await data("eval", `[(${expression})]`))[0];
	const clearLog = () =>
		evaluate("document.getElementById('event-log').textContent='[]'");
	const log = (): Promise<RecordedEvent[]> =>
		evaluate("JSON.parse(document.getElementById('event-log').textContent)");
	const active = () => evaluate("document.activeElement.id");
	const value = (id: string) =>
		evaluate(`document.getElementById(${JSON.stringify(id)}).value`);
	const editorValue = () =>
		evaluate("document.getElementById('editor').innerText");
	const native = () =>
		evaluate(
			"[...document.getElementById('many').selectedOptions].map(o=>o.value)",
		);
	const custom = () =>
		evaluate(
			"[...document.querySelectorAll('#options [aria-selected=true]')].map(e=>e.dataset.value)",
		);
	const checked = () => evaluate("document.getElementById('agree').checked");
	const formResponse = Promise.withResolvers<void>();
	const getRef = async (accessibleName: string) => {
		const node = snapshotRefs((await data("snapshot")).nodes).find(
			(node) => node.name === accessibleName,
		);
		if (node) return node.ref;
		assert.fail(accessibleName);
	};
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const path = new URL(request.url).pathname;
			let body = markup;
			if (path === "/form") {
				body =
					'<form method="post" action="/submitted"><input id="entry"></form>';
			} else if (path === "/submitted") {
				await formResponse.promise;
				body = '<p id="submitted">Submitted</p>';
			} else if (path !== "/child") {
				body += '<iframe id="child" src="/child" title="Child"></iframe>';
			}
			return new Response(body, {
				headers: { "Content-Type": "text/html;charset=utf-8" },
			});
		},
	});
	try {
		await run("session", "start", name, "--url", server.url.href);
		const discovery = JSON.parse(await run("--json", "--llms-full")).data
			.commands;
		for (const path of [
			"click",
			"dblclick",
			"fill",
			"focus",
			"type",
			"check",
			"uncheck",
			"select",
		]) {
			assert.doesNotMatch(await run("help", path), /--selector/);
			const leaf = discovery.find(
				(item: { name: string }) => item.name === path,
			);
			assert.ok(leaf.schema.args.properties.selector);
			assert.ok(!leaf.flags.includes("--selector"));
		}
		assert.deepEqual(
			Object.keys(
				discovery.find((item: { name: string }) => item.name === "keyboard")
					.actions,
			),
			["type", "inserttext"],
		);
		for (const method of ["type", "inserttext"])
			assert.match(await run("help", "keyboard", method), /<text>/);

		const focused = await data("focus", "#name");
		assert.equal(focused.element.id, "name");
		assert.equal(focused.element.url, server.url.href);
		assert.equal(await active(), "name");
		assert.deepEqual(
			(await log()).map((event) => event.slice(0, 2)),
			[["focusin", "name"]],
		);
		await clearLog();
		const typed = await data("type", "#name", "--delay", "45", "ab");
		assert.deepEqual(typed, { requestedLength: 2, actualLength: 5 });
		assert.equal(await value("name"), "oldab");
		const events = await log();
		const keyEvents = ["keydown", "keypress", "beforeinput", "input", "keyup"];
		assert.deepEqual(
			events.map((event) => event[0]),
			[...keyEvents, ...keyEvents],
		);
		assert.deepEqual(
			events.filter((event) => event[0] === "keydown").map((event) => event[2]),
			["a", "b"],
		);
		const first = events[0];
		const second = events[5];
		assert.ok(
			first && second && second[3] - first[3] >= 35,
			JSON.stringify(events),
		);

		await clearLog();
		const literal = await data("type", "#name", "--clear", "--", "--clear");
		assert.deepEqual(literal, { requestedLength: 7, actualLength: 7 });
		assert.equal(await value("name"), "--clear");
		assert.equal(
			(await log()).filter((event) => event[0] === "input").length,
			8,
		);
		assert.deepEqual(
			(await log())
				.filter((event) => event[0] === "keydown")
				.map((event) => event[2]),
			["Delete", "-", "-", "c", "l", "e", "a", "r"],
		);
		await cli("type", "#caption", "x");
		assert.equal(await value("name"), "--clearx");
		assert.equal(
			(await data("type", "#limited", "12345")).warning,
			"value_changed",
		);
		assert.equal(await value("limited"), "123");
		await cli("focus", "--name", "Name", "--exact");
		assert.equal(await active(), "name");
		await clearLog();
		for (const [args, pattern] of [
			[["focus", "#plain"], /not_focusable/],
			[["focus", ".duplicate"], /strict mode violation/],
			[["focus", "@e999"], /Unknown ref/],
			[["focus", "#absent"], /timeout|timed out/i],
			[["focus", "#name", "extra"], /Unexpected positional/],
			[["type", "#name"], /Missing|required/i],
			[["type", "#name", "one", "extra"], /Unexpected positional/],
			[["type", "#disabled", "secret"], /disabled/],
			[["type", "#readonly", "--clear", "secret"], /read_only/],
			[["type", "#plain", "secret"], /not_editable/],
			[["type", "#button", "secret"], /not_editable/],
			[["type", "#name", "--delay", "-1", "secret"], /non-negative integer/],
			[
				["type", "#name", "--delay", "1", "--delay", "2", "secret"],
				/Repeated option/,
			],
			[
				["type", "#name", "--clear", "--delay", "2000", "secret"],
				/remaining|time/i,
			],
			[["keyboard", "type"], /text|Missing/i],
			[["keyboard", "type", "one", "extra"], /Unexpected positional/],
			[
				["keyboard", "insertText", "secret"],
				/Unknown command|Browser selectors cannot target|Usage: .* keyboard/,
			],
		] as const) {
			const error = await fail([...args], pattern);
			assert.doesNotMatch(JSON.stringify(error), /secret/);
		}
		assert.equal(await active(), "name");
		assert.equal(await value("name"), "--clearx");
		assert.equal(await value("disabled"), "untouched");
		assert.equal(await value("readonly"), "keep");
		assert.deepEqual(await log(), []);

		await evaluate(
			"document.getElementById('name').addEventListener('input',()=>document.getElementById('next').focus(),{once:true})",
		);
		await fail(["type", "#name", "ab"], /focus_changed/);
		assert.equal(await value("name"), "--clearxa");
		assert.equal(await value("next"), "");
		await cli("focus", "#editor");
		await clearLog();
		await cli("keyboard", "type", "AB");
		assert.equal(await editorValue(), "AB");
		assert.deepEqual(
			(await log()).map((event) => event[0]),
			[...keyEvents, ...keyEvents],
		);
		await clearLog();
		await cli("keyboard", "inserttext", "中文🙂");
		assert.equal(await editorValue(), "AB中文🙂");
		assert.deepEqual(
			(await log()).map((event) => event.slice(0, 3)),
			[
				["beforeinput", "editor", "中文🙂"],
				["input", "editor", "中文🙂"],
			],
		);
		await cli("keyboard", "type", "--clear");
		assert.equal(await editorValue(), "AB中文🙂--clear");

		const agree = await getRef("Agree");
		await clearLog();
		for (const [operation, selector, state, changed] of [
			["check", agree, true, true],
			["check", "#agree", true, false],
			["uncheck", "#agree", false, true],
			["uncheck", "#agree", false, false],
		] as const) {
			assert.deepEqual(await data(operation, selector), {
				checked: state,
				changed,
			});
			assert.equal(await checked(), state);
		}
		assert.deepEqual(
			(await log())
				.filter(
					(event) =>
						event[1] === "agree" &&
						["click", "input", "change"].includes(event[0]),
				)
				.map((event) => event[0]),
			["click", "input", "change", "click", "input", "change"],
		);
		await clearLog();
		await fail(["check", "#disabled-check"], /disabled/);
		await fail(["uncheck", "#radio"], /radio/);
		await fail(["check", "#plain"], /checkbox|checked/);
		assert.deepEqual(await log(), []);
		assert.deepEqual(await data("check", "#custom"), {
			checked: true,
			changed: true,
		});
		assert.deepEqual(await data("uncheck", "#custom"), {
			checked: false,
			changed: true,
		});
		assert.equal(
			await evaluate(
				"document.getElementById('custom').getAttribute('aria-checked')",
			),
			"false",
		);

		await clearLog();
		for (const [args, pattern] of [
			[["select", "#many", "a", "missing"], /option_not_found/],
			[["select", "#many", "a", "Same"], /ambiguous/],
			[["select", "#many", "a", "z"], /disabled/],
			[["select", "#single", "a", "b"], /not_multiple/],
			[["select", "#options", "a", "missing"], /option_not_found/],
			[["select", "#options", "a", "Same"], /ambiguous/],
			[["select", "#options", "a", "z"], /disabled/],
		] as const)
			await fail([...args], pattern);
		assert.deepEqual(await native(), []);
		assert.equal(await value("single"), "a");
		assert.deepEqual(await custom(), []);
		assert.deepEqual(await log(), []);
		await cli("select", "#many", "a", "b", "--by", "value");
		assert.deepEqual(await native(), ["a", "b"]);
		assert.deepEqual(
			(await log()).map((event) => event.slice(0, 2)),
			[
				["input", "many"],
				["change", "many"],
			],
		);
		await cli("select", "#many", "a b", "--by", "value");
		assert.deepEqual(await native(), ["a b"]);
		await clearLog();
		await cli("select", "#options", "a", "b", "--by", "value");
		await cli("select", "#options", "a", "b", "--by", "value");
		assert.deepEqual(await custom(), ["a", "b"]);
		assert.deepEqual(
			(await log())
				.filter((event) => event[0] === "click")
				.map((event) => event[1]),
			["opt-a", "opt-b"],
		);

		await cli("frame", "switch", "--selector", "#child");
		assert.equal(
			(await data("focus", await getRef("Name"))).element.url,
			new URL("/child", server.url).href,
		);
		await cli("type", "#name", "--clear", "child");
		await cli("keyboard", "type", "X");
		await cli("keyboard", "inserttext", "日");
		assert.equal(await active(), "name");
		assert.equal(await value("name"), "childX日");
		await cli("check", "#agree");
		assert.equal(await checked(), true);
		await cli("frame", "main");
		assert.equal(await active(), "child");
		assert.equal(await value("name"), "--clearxa");
		assert.equal(await checked(), false);

		const file = join(scratch, "keyboard-flow.json");
		await Bun.write(
			file,
			JSON.stringify({
				steps: [
					{ command: "focus", input: { selector: "#name" } },
					{
						command: "type",
						input: { selector: "#name", text: "type", clear: true, delay: 0 },
					},
					{ command: "keyboard type", input: { text: "Y" } },
					{ command: "keyboard inserttext", input: { text: "文" } },
					{ command: "press", input: { keys: ["z"] } },
					{ command: "check", input: { selector: "#agree" } },
					{ command: "uncheck", input: { selector: "#agree" } },
					{
						command: "select",
						input: { selector: "#many", option: ["a", "b"], by: "value" },
					},
				],
			}),
		);
		await cli("flow", "run", file);
		assert.equal(await value("name"), "typeY文z");
		assert.equal(await checked(), false);
		assert.deepEqual(await native(), ["a", "b"]);
		await cli("tab", "rename", "target");
		await cli("tab", "new", server.url.href, "--name", "front");
		await cli("page-eval", "page.bringToFront().then(() => true)");
		const background = (...args: string[]) => cli("--tab", "target", ...args);
		await background("tab", "keep", "throttled");
		await background("frame", "switch", "--selector", "#child");
		await background("type", "#name", "--clear", "background-child");
		await background("press", "z");
		assert.equal(
			await background("get", "value", "#name"),
			"background-childz",
		);
		await background("frame", "main");
		assert.equal(await background("get", "value", "#name"), "typeY文z");
		assert.equal(await value("name"), "old");
		assert.equal(
			await background("eval", "document.visibilityState"),
			"hidden",
		);
		assert.equal(await cli("eval", "document.hasFocus()"), "true");
		console.log(
			"PASS: keyboard focus, flags, event order and timing, Unicode insertion, idempotent checks, atomic option preflight, selected frame and Flow",
		);

		await cli("goto", new URL("/form", server.url).href);
		await cli("focus", "#entry");
		assert.equal(
			await cli("--timeout", "2500", "press", "Enter"),
			"Pressed Enter",
		);
		formResponse.resolve();
		await cli("wait", "--url", "/submitted");
		await cli("wait", "#submitted");
		console.log(
			"PASS: press returns before the native form response and explicit wait observes navigation",
		);
	} finally {
		formResponse.resolve();
		server.stop(true);
	}
}
