import assert from "node:assert/strict";
import { join } from "node:path";

export type Harness = {
	run: (...args: string[]) => Promise<string>;
	command: (
		args: string[],
		stdin?: string | Uint8Array,
	) => Promise<{ code: number; out: string; err: string }>;
	sessions: Set<string>;
	scratch: string;
};

type SnapshotNode = {
	role: string;
	name: string;
	ref?: string;
	children?: SnapshotNode[];
};

// A label and its control may share a name. Only published refs are targets.
export function snapshotRefs(
	nodes: SnapshotNode[],
): (SnapshotNode & { ref: string })[] {
	return nodes.flatMap((node) => [
		...(node.ref ? [{ ...node, ref: node.ref }] : []),
		...snapshotRefs(node.children ?? []),
	]);
}

function serve(html: string, child: string) {
	return Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: (request) =>
			new Response(new URL(request.url).pathname === "/child" ? child : html, {
				headers: { "Content-Type": "text/html;charset=utf-8" },
			}),
	});
}

export async function checkTargets({
	run,
	command,
	sessions,
	scratch,
}: Harness) {
	const name = "targets";
	sessions.add(name);
	const scope = ["--session", name];
	const cli = (...args: string[]) => run(...scope, ...args);
	const data = async (...args: string[]) =>
		JSON.parse(await run("--json", ...scope, ...args)).data;
	const fail = async (...args: string[]) => {
		const result = await command(["--json", ...scope, ...args]);
		assert.notEqual(result.code, 0, JSON.stringify({ args, ...result }));
		return result.out + result.err;
	};
	const flow = async (steps: unknown[]) => {
		const file = join(scratch, "targets.json");
		await Bun.write(file, JSON.stringify({ steps }));
		return file;
	};
	const button = `<button class="act" onclick="this.dataset.clicked='yes'">Save</button>`;
	// A sandbox without allow-same-origin creates an opaque origin even on
	// loopback. This keeps the cross-origin DOM boundary without relying on
	// permission for a second local network origin in headless Chrome.
	const parent = serve(
		`<title>Parent</title><p id="only-parent">Parent information</p>` +
			button +
			`<iframe id="before" name="before"></iframe><iframe id="child" name="child" style="position:absolute;left:300px;top:100px;width:420px;height:340px;border:0" sandbox="allow-scripts" src="/child"></iframe>`,
		`<title>Child</title><main id="only-child">Child information</main>` +
			button +
			`<iframe id="nested" name="list" srcdoc="<title>Nested</title><button>Nested only</button>"></iframe>`,
	);
	const childURL = new URL("/child", parent.url).href;
	try {
		await run("session", "start", name, "--url", parent.url.href);
		const first = (await data("tab", "list"))[0].tabId;
		// Starting a tab only guarantees the parent has navigated. Require the actual
		// cross-origin subtree before querying the set of loaded frames.
		await cli(
			"page-eval",
			`page.frameLocator('#child').frameLocator('#nested').locator('button').waitFor({state:'attached',timeout:10000})`,
		);
		assert.equal(
			await cli(
				"eval",
				"document.querySelector('#child').contentDocument === null",
			),
			"true",
		);
		const loaded = await data("frame", "list");
		assert.ok(
			loaded.some((row: { url: string }) => row.url === childURL),
			JSON.stringify(loaded),
		);
		const initial = await data("snapshot");
		const buttons = snapshotRefs(initial.nodes).filter(
			(node: { name: string }) => node.name === "Save",
		);
		assert.equal(buttons.length, 2);
		await cli("click", buttons[1].ref);
		assert.equal(await cli("element-count", "[data-clicked]"), "0");
		assert.equal(
			await cli(
				"page-eval",
				`page.frameLocator('#child').locator('[data-clicked]').count()`,
			),
			"1",
		);
		await cli(
			"page-eval",
			`page.frameLocator('#child').locator('.act').evaluate(button=>button.removeAttribute('data-clicked'))`,
		);

		// Loading a new document in the existing iframe must also invalidate
		// references captured from a whole-tab snapshot, even at the same URL.
		await cli(
			"page-eval",
			`page.frame({ name: 'child' }).goto(${JSON.stringify(childURL)}).then(()=>true)`,
		);
		await cli(
			"page-eval",
			`page.frameLocator('#child').frameLocator('#nested').locator('button').waitFor({state:'attached'})`,
		);
		assert.match(await fail("click", buttons[1].ref), /stale/i);
		assert.equal(
			await cli(
				"page-eval",
				`page.frameLocator('#child').locator('[data-clicked]').count()`,
			),
			"0",
		);
		for (const args of [
			[],
			["child", "1"],
			["--selector"],
			["--selector", ""],
			["--selector", "#child", "child"],
			["--selector", "#before", "--selector", "#child"],
			["--selector", "iframe"],
			["--selector", ".act"],
			["http://"],
		])
			await fail("frame", "switch", ...args);
		await cli("frame", "switch", childURL);
		assert.equal(await cli("eval", "document.title"), "Child");
		assert.match(await fail("click", buttons[1].ref), /Unknown ref|stale/i);
		await cli("frame", "switch", "list");
		assert.equal(await cli("eval", "document.title"), "Nested");
		await cli("frame", "main");
		await cli("frame", "switch", "--selector", "#child");
		assert.equal(await cli("eval", "document.title"), "Child");
		assert.equal(await cli("eval", "location.href"), childURL);
		assert.equal(await cli("page-eval", "page.title()"), "Parent");
		await cli(
			"page-eval",
			`page.evaluate(()=>document.querySelector('#before').remove())`,
		);
		const selected = (await data("frame", "list")).filter(
			(frame: { selected: boolean }) => frame.selected,
		);
		assert.equal(selected.length, 1);
		assert.equal(selected[0].name, "child");
		assert.match(await cli("frame", "list"), /\[selected\] child/);
		assert.match(await cli("text"), /Child information/);
		assert.doesNotMatch(await cli("snapshot"), /Parent information/);
		assert.match(await cli("html", "#only-child"), /^<main /);
		assert.equal(
			await cli("html", "#only-child", "--inner"),
			"Child information",
		);
		assert.equal(await cli("text", "#only-child"), "Child information");
		assert.equal(await cli("attr", "#only-child", "id"), "only-child");
		const crop = (...args: string[]) => [
			"screenshot",
			"take",
			"--out",
			join(scratch, "frame.png"),
			...args,
		];
		await cli(
			"eval",
			"document.querySelector('.act').style.cssText='position:absolute;left:10px;top:50px;width:103px;height:35px'",
		);
		const childRef = snapshotRefs((await data("snapshot")).nodes).find(
			(node: { name: string }) => node.name === "Save",
		).ref;
		assert.equal(await cli("text", childRef), "Save");
		assert.match(await cli("html", childRef), /^<button /);
		assert.equal(await cli("html", childRef, "--inner"), "Save");
		assert.equal(await cli("attr", childRef, "class"), "act");
		for (const selector of [".act", childRef]) {
			const shot = await data(...crop("--selector", selector));
			assert.equal(shot.kind, "element");
			assert.equal(shot.usable, true);
			assert.deepEqual(shot.css, { x: 310, y: 150, width: 103, height: 35 });
			assert.deepEqual(shot.pixels, { width: 103, height: 35 });
		}
		assert.match(
			await fail(...crop("--selector", "#only-parent")),
			/No element/,
		);
		await cli("wait", "#only-child");
		await cli("wait", "#only-parent", "--state", "hidden");
		await fail("wait", "[", "--state", "hidden");
		await fail("assert", "not-visible", "[");
		await cli("click", ".act");
		assert.equal(
			await cli("eval", `document.querySelector('.act').dataset.clicked`),
			"yes",
		);
		await cli("frame", "switch", "--selector", "#nested");
		assert.equal(await cli("eval", "document.title"), "Nested");
		await cli("frame", "switch", String(selected[0].index));
		const source = await data("snapshot", "-i");
		await cli("tab", "new", parent.url.href);
		const destination = await data("snapshot", "-i");
		assert.notEqual(source.nodes[0].ref, destination.nodes[0].ref);
		assert.match(await fail("click", source.nodes[0].ref), /Unknown ref/);
		assert.equal(await cli("eval", "document.title"), "Parent");
		assert.equal(await cli("--tab", first, "eval", "document.title"), "Child");
		await cli("--tab", first, "tab", "switch");
		const file = await flow([
			{ command: "frame main" },
			{ command: "frame switch", input: { selector: "#child" } },
			{
				if: {
					condition: { elementVisible: "#only-child" },
					// biome-ignore lint/suspicious/noThenProperty: Flow branch.
					then: [
						{
							command: "eval",
							input: { expression: "document.body.dataset.flow='yes'" },
						},
					],
				},
			},
		]);
		await cli("flow", "run", file);
		assert.equal(await cli("eval", "document.body.dataset.flow"), "yes");
		await fail(
			"flow",
			"run",
			await flow([
				{
					if: {
						condition: { elementNotVisible: "[" },
						// biome-ignore lint/suspicious/noThenProperty: Flow branch.
						then: [
							{
								command: "eval",
								input: { expression: "document.body.dataset.flow='unsafe'" },
							},
						],
					},
				},
			]),
		);
		assert.equal(await cli("eval", "document.body.dataset.flow"), "yes");
		await cli(
			"page-eval",
			`page.evaluate(()=>{const frame=document.querySelector('#child');frame.replaceWith(frame.cloneNode(true))})`,
		);
		await cli(
			"page-eval",
			`page.frameLocator('#child').locator('.act').waitFor({state:'attached'})`,
		);
		assert.match(await fail("click", ".act"), /detached/i);
		assert.equal(
			await cli(
				"page-eval",
				`page.frameLocator('#child').locator('[data-clicked]').count()`,
			),
			"0",
		);
		assert.match(await fail("wait", ".act", "--state", "hidden"), /detached/i);
		assert.match(await fail(...crop("--selector", ".act")), /detached/i);
		assert.equal((await data(...crop())).kind, "viewport");
		assert.equal(
			(await data("frame", "list")).some(
				(f: { selected: boolean }) => f.selected,
			),
			false,
		);
		await cli("frame", "main");
		assert.equal(await cli("eval", "document.title"), "Parent");
		assert.equal(await cli("element-count", "[data-clicked]"), "0");
		console.log(
			"PASS: frame scope across origins, nested selectors, tabs, DOM reads and actions, Flow and detachment",
		);
		await cli(
			"eval",
			`document.body.innerHTML='<button id="a">Save</button><button id="b">Save</button>';document.body.onclick=event=>document.body.dataset.hit=event.target.id`,
		);
		const original = await data("snapshot", "--selector", "#a");
		const ref = original.nodes[0].ref;
		assert.ok(ref);
		await cli("eval", `document.body.prepend(document.getElementById('b'))`);
		await cli("click", ref);
		assert.equal(await cli("eval", "document.body.dataset.hit"), "a");
		await cli("eval", `location.hash='next'`);
		await cli("back");
		await cli("forward");
		await cli("click", ref);
		assert.equal(await cli("eval", "document.body.dataset.hit"), "a");
		await cli(
			"eval",
			`document.body.dataset.hit='none';const el=document.getElementById('a');el.replaceWith(el.cloneNode(true))`,
		);
		for (const args of [
			["click", ref],
			["element-count", ref],
			["text", ref],
			["extract", "select", ref],
			["scrollintoview", ref],
			["screenshot", "take", "--selector", ref],
			["assert", "element-count", ref, "0"],
		]) {
			assert.match(await fail(...args), /stale|replaced/i, args.join(" "));
		}
		assert.equal((await data("element-count", "#absent")).count, 0);
		console.log(
			"PASS: a detached ref is invalid in actions, reads, counts, extraction, scrolling, screenshots and assertions; missing CSS counts zero",
		);
		assert.equal(await cli("eval", "document.body.dataset.hit"), "none");
		const beforeRefresh = await data("snapshot", "--selector", "#b");
		assert.match(await fail("click", ref), /Unknown ref/);
		await cli("reload");
		assert.match(await fail("click", beforeRefresh.nodes[0].ref), /stale/i);
		assert.equal(await cli("eval", "document.title"), "Parent");
		console.log(
			"PASS: refs follow the original node through reorder and fragment history, rejecting replacements, foreign tabs, new snapshots and reloads",
		);
		await cli(
			"eval",
			`document.body.innerHTML='<button role="combobox" aria-label="Language" onclick="this.dataset.clicked=1">Language</button><div id="overlay" style="position:fixed;inset:0" onclick="this.dataset.clicked=1"></div>'`,
		);
		const combo = snapshotRefs((await data("snapshot")).nodes).find(
			(node: { role: string }) => node.role === "combobox",
		);
		assert.ok(combo?.ref);
		assert.match(
			await fail("--timeout", "4000", "click", combo.ref),
			/intercepts pointer events|obscured|blocked by/i,
		);
		assert.equal(await cli("element-count", "[data-clicked]"), "0");
		console.log(
			"PASS: an overlay blocks a combobox ref without receiving the click",
		);
		const setBody = async (html: string) =>
			cli(
				"eval",
				`document.body.innerHTML=${JSON.stringify(html)};document.body.dataset.hit='none';document.body.onclick=e=>document.body.dataset.hit=e.target.id`,
			);
		const hit = () => cli("eval", "document.body.dataset.hit");
		const value = (id: string) =>
			cli("eval", `[document.getElementById('${id}').value]`).then(
				(raw) => JSON.parse(raw)[0],
			);
		await setBody(
			`<button id="first">Save draft</button><button id="second">Save</button><button id="third">click</button>`,
		);
		for (const args of [
			["click"],
			["click", "button", "extra"],
			["click", "button"],
			["click", "--name", "Save"],
			["click", "--name", "Save", "--selector", "#first"],
			["click", "button", "--index", "1", "--near", "Save"],
			["click", "button", "--index", "-1"],
			["click", "button", "--index", "0", "--index", "1"],
			["find", "role"],
			["find", "role", "button", "click", "click"],
			["find", "role", "button", "click", "--name", "Save"],
			["find", "role", "button", "click", "--name", "Save", "--name", "click"],
			["find", "role", "button", "--exact"],
			[
				"find",
				"role",
				"button",
				"click",
				"--name",
				"Save",
				"--exact",
				"--exact",
			],
		])
			await fail(...args);
		assert.equal(await hit(), "none");
		await cli("find", "role", "button", "click", "--name", "Save", "--exact");
		assert.equal(await hit(), "second");
		await cli("click", "#first");
		assert.equal(await hit(), "first");
		await cli("find", "role", "BUTTON", "--name", "click", "--exact");
		assert.equal(await hit(), "third");
		await cli("click", "--name", "Save", "--exact");
		assert.equal(await hit(), "second");
		await cli("click", "button", "--near", "click");
		assert.equal(await hit(), "third");
		await fail("click", "button", "--near", "Save");
		assert.equal(await hit(), "third");
		await cli("click", "button", "--index", "0");
		assert.equal(await hit(), "first");
		await cli("click", "--name", "Save", "--index", "1");
		assert.equal(await hit(), "second");
		await cli(
			"eval",
			`document.body.insertAdjacentHTML('beforeend','<a href="#dup">Save</a>')`,
		);
		await fail("click", "--name", "Save", "--exact");
		assert.equal(await hit(), "second");
		await cli(
			"eval",
			`document.body.insertAdjacentHTML('beforeend','<button>Save</button>');document.body.dataset.hit='none'`,
		);
		await fail("find", "role", "button", "click", "--name", "Save", "--exact");
		assert.equal(await hit(), "none");
		console.log(
			"PASS: exact role and name matching, direct CSS and explicit index, no writes for ambiguous or invalid targets",
		);
		await setBody(
			`<input id="short" maxlength="3" value="old" aria-label="Code"><input id="note" value="seed" aria-label="Note"><input id="rewrite" oninput="this.value='x'"><button id="bad">Wrong</button>`,
		);
		const field = snapshotRefs((await data("snapshot")).nodes).find(
			(node: { name: string }) => node.name === "Code",
		).ref;
		for (const args of [
			[field],
			["--name", "Code"],
			["--selector", "#short"],
			["#short", "a", "b"],
			["#short", "--index", "0", "--index", "1", "extra"],
			["input", "unsafe"],
		])
			await fail("fill", ...args);
		assert.equal(await value("short"), "old");
		assert.deepEqual(await data("fill", field, ""), {
			requestedLength: 0,
			actualLength: 0,
		});
		assert.equal(await value("short"), "");
		assert.deepEqual(await data("fill", field, "12345"), {
			requestedLength: 5,
			actualLength: 3,
			warning: "value_truncated",
		});
		assert.equal(await value("short"), "123");
		const receipt = await cli("fill", "#short", "sensitive");
		assert.match(receipt, /value_truncated.*9.*3/);
		assert.doesNotMatch(receipt, /sensitive/);
		assert.doesNotMatch(await fail("fill", "#bad", "sensitive"), /sensitive/);
		assert.equal(
			(await data("fill", "#rewrite", "sensitive")).warning,
			"value_changed",
		);
		await cli("fill", "--name", "Note", "--exact", "--", "--by");
		assert.equal(await value("note"), "--by");
		await cli("fill", "#note", "");
		assert.equal(await value("note"), "");
		await cli("fill", "#note", "click");
		assert.equal(await value("note"), "click");
		await cli("fill", "#note", "");
		assert.equal(await value("note"), "");
		console.log(
			"PASS: empty, missing, literal and sensitive fill values, readback separates maxlength truncation from page rewrites",
		);
		await setBody(`<select id="native" aria-label="Country"><option value="none">Unset</option><option value="x">Choice</option><option value="y">Choice</option><option value="Choice">Other</option><option disabled value="z">Disabled</option><option value="--by">New&nbsp; York</option></select>
   <select id="many" multiple><option value="a">A</option><option value="b">B</option></select>
   <button id="combo" role="combobox" aria-expanded="false" aria-controls="choices" onclick="this.setAttribute('aria-expanded','true');document.getElementById('choices').hidden=false">Choose</button>
   <div role="listbox" id="choices" hidden><div id="cx" role="option" data-value="x" aria-label="Choice">Hold</div><div role="option" id="cy" data-value="y">Choice</div><div role="option" aria-disabled="true" id="cz" data-value="z">Disabled</div></div>
   <div role="listbox"><div id="unrelated" role="option" data-value="y">Choice</div></div>`);
		const selectRef = snapshotRefs((await data("snapshot")).nodes).find(
			(node: { name: string }) => node.name === "Country",
		).ref;
		for (const args of [
			[selectRef],
			["#native", "--by", "label"],
			["#native", "xx"],
			["#native", "x", "y"],
			["#native", "z"],
			["#native", "x", "--by", "id"],
			["#native", "x", "--by", "value", "--by", "label"],
		])
			await fail("select", ...args);
		assert.match(await fail("select", selectRef, "Choice"), /ambiguous/);
		assert.match(
			await fail("select", "#native", "Choice", "--by", "label"),
			/ambiguous/,
		);
		assert.equal(await value("native"), "none");
		await cli("select", selectRef, "--by", "value", "y");
		assert.equal(await value("native"), "y");
		await cli(
			"select",
			"--name",
			"Country",
			"--exact",
			"Choice",
			"--by",
			"value",
		);
		assert.equal(await value("native"), "Choice");
		await cli("select", "#native", "New York", "--by", "label");
		assert.equal(await value("native"), "--by");
		await cli("select", "#native", "--by", "value", "--", "--by");
		await fail("select", "#many", "a", "invalid");
		assert.equal(await value("many"), "");
		await cli("select", "#many", "--by", "value", "a", "b");
		assert.equal(await cli("element-count", "#many option:checked"), "2");
		assert.match(
			await fail("select", "#combo", "--by", "label", "Choice"),
			/ambiguous/,
		);
		assert.equal(await hit(), "combo");
		assert.match(
			await fail("select", "#combo", "--by", "value", "z"),
			/disabled/,
		);
		assert.equal(await hit(), "combo");
		await cli("select", "#combo", "y", "--by", "value");
		assert.equal(await hit(), "cy");
		console.log(
			"PASS: ambiguous native and custom options, explicit value/label, disabled and unrelated options, multi-select preflight",
		);
		await setBody(
			`<input id="flow" aria-label="Field" value="old"><button id="draft">Save draft</button><button id="save">Save</button><select id="s"><option>other</option><option>select</option></select>`,
		);
		await cli(
			"flow",
			"run",
			await flow([
				{ command: "fill", input: { selector: "#flow", value: "" } },
				{
					command: "select",
					input: { selector: "#s", by: "value", option: "select" },
				},
				{
					command: "find role",
					input: { role: "button", action: "click", name: "Save", exact: true },
				},
			]),
		);
		assert.equal(await value("flow"), "");
		assert.equal(await value("s"), "select");
		assert.equal(await hit(), "save");
		console.log(
			"PASS: named Flow inputs use the same target, fill, select and find role semantics",
		);
		await setBody(
			`<input id="mail" aria-label="Email" maxlength="3"><select id="menu" aria-label="Channel"><option>other</option><option>web</option></select><input type="checkbox" aria-label="Test">`,
		);
		const formResult = await cli(
			"form",
			"--data",
			JSON.stringify({ Email: "private", Channel: "web", Test: true }),
		);
		assert.doesNotMatch(formResult, /private/);
		assert.match(formResult, /value_truncated/);
		assert.equal(await value("mail"), "pri");
		assert.equal(await value("menu"), "web");
		assert.equal(await cli("element-count", "input:checked"), "1");
		await cli(
			"eval",
			`document.body.insertAdjacentHTML('beforeend','<input aria-label="Email">')`,
		);
		await fail("form", "--data", JSON.stringify({ Email: "other" }));
		assert.equal(await value("mail"), "pri");
		await setBody(
			`<table aria-label="Report" id="ta"><tr><td>A</td></tr></table><table aria-label="Report" id="tb"><tr><td>B</td></tr></table>`,
		);
		const table = snapshotRefs((await data("snapshot")).nodes).find(
			(node: { role: string }) => node.role === "table",
		).ref;
		assert.ok(table);
		await cli("eval", `document.body.prepend(document.getElementById('tb'))`);
		assert.deepEqual(await data("extract", "table", table), [{ col1: "A" }]);
		await cli("eval", `document.getElementById('ta').remove()`);
		await fail("extract", "table", table);
		console.log(
			"PASS: form rejects ambiguous fields and hides values, table extraction follows the original node",
		);
	} finally {
		parent.stop(true);

		await run("session", "stop", name);
	}
}

export async function checkPluginFrames(
	run: Harness["run"],
	left: string[],
	right: string[],
	plugin: string[],
) {
	const sides = [left, right];
	await Promise.all(
		sides.map(async (tab, i) => {
			const field = `<input aria-label="Code"><button onclick="document.title=document.querySelector('input').value">Go</button>`;
			await run(
				...tab,
				"eval",
				`document.body.insertAdjacentHTML('beforeend','<button id="probe" style="position:fixed;inset:0 auto auto 0;width:50px;height:50px" onclick="this.dataset.clicked=1">Top</button><iframe id="embedded"></iframe>'); document.querySelector('#embedded').srcdoc=${JSON.stringify(`<title>Frame${i}</title>${field}`)}`,
			);
			await run(
				...tab,
				"page-eval",
				`page.frameLocator('#embedded').locator('input').waitFor({state:'attached'})`,
			);
			await run(...tab, "frame", "switch", "--selector", "#embedded");
			await run(...tab, "wait", "input");
			assert.equal(await run(...tab, "eval", "document.title"), `Frame${i}`);
			const { data } = JSON.parse(await run("--json", ...tab, "snapshot"));
			const refs = snapshotRefs(data.nodes);
			const input = refs.find((node) => node.role === "textbox");
			const button = refs.find((node) => node.role === "button");
			assert.ok(input && button);
			assert.equal(input.name, "Code");
			assert.equal(button.name, "Go");
			await run(...tab, "fill", input.ref, `done${i}`);
			await run(...tab, "click", button.ref);
			assert.equal(await run(...tab, "eval", "document.title"), `done${i}`);
			assert.equal(JSON.parse(await run(...tab, ...plugin, "title")), "Ready");
		}),
	);
	await run(...left, "frame", "main");
	assert.equal(await run(...right, "eval", "document.title"), "done1");
	await run(
		...right,
		"page-eval",
		`page.locator('#embedded').evaluate(el=>el.remove())`,
	);
	assert.equal(JSON.parse(await run(...right, ...plugin, "probe")), "1");
	assert.equal(await run(...left, "element-count", "[data-clicked]"), "0");
	await run(...right, "frame", "main");
	for (const tab of sides)
		await run(
			...tab,
			"eval",
			`document.querySelector('#probe').remove();document.querySelector('#embedded')?.remove();true`,
		);
	console.log(
		"PASS: concurrent frame targets are tab-local, API 6 plugins retain page coordinates after frame detachment",
	);
}
