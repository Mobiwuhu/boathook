import assert from "node:assert/strict";
import { join } from "node:path";

type Harness = {
	run: (...args: string[]) => Promise<string>;
	command: (
		args: string[],
	) => Promise<{ code: number; out: string; err: string }>;
	sessions: Set<string>;
	scratch: string;
};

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
			`<iframe id="before" name="before"></iframe><iframe id="child" name="child" sandbox="allow-scripts" src="/child"></iframe>`,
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
		const buttons = initial.nodes.filter(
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
		assert.doesNotMatch(await cli("snapshot", "-i"), /Parent information/);
		assert.match(await cli("html", "#only-child"), /Child information/);
		await cli("wait", "visible", "#only-child");
		await cli("wait", "hidden", "#only-parent");
		await fail("wait", "hidden", "[");
		await fail("assert", "not-visible", "[");
		await cli("click", "--selector", ".act");
		assert.equal(
			await cli("eval", `document.querySelector('.act').dataset.clicked`),
			"yes",
		);
		await cli("frame", "switch", "--selector", "#nested");
		assert.equal(await cli("eval", "document.title"), "Nested");
		await cli("frame", "switch", String(selected[0].index));
		const source = await data("snapshot");
		await cli("tab", "new", parent.url.href);
		const destination = await data("snapshot");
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
			`page.evaluate(()=>document.querySelector('#child').remove())`,
		);
		assert.match(await fail("click", "--selector", ".act"), /detached/i);
		assert.match(await fail("wait", "hidden", ".act"), /detached/i);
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
		const original = await data("snapshot");
		const ref = original.nodes[0].ref;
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
		assert.match(await fail("click", ref), /stale|replaced/i);
		assert.equal(await cli("eval", "document.body.dataset.hit"), "none");
		const beforeRefresh = await data("snapshot");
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
		const combo = (await data("snapshot")).nodes.find(
			(node: { role: string }) => node.role === "combobox",
		);
		assert.ok(combo?.ref);
		assert.match(
			await fail("click", combo.ref),
			/intercepts pointer events|obscured|blocked by/i,
		);
		assert.equal(await cli("element-count", "[data-clicked]"), "0");
		console.log(
			"PASS: an overlay blocks a combobox ref without receiving the click",
		);
	} finally {
		parent.stop(true);

		await run("session", "stop", name);
	}
}
