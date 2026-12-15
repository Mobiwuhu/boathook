import assert from "node:assert/strict";
import { join } from "node:path";
import type { Harness } from "./targets.ts";

const html = `<!doctype html>
<style>
html, .pane, #inner { scroll-behavior: smooth }
body { margin: 0; width: 3300px; height: 3700px }
.pane { position: absolute; top: 15px; width: 180px; height: 140px; overflow: auto }
#pane { left: 15px }
#other { left: 220px }
#inner { position: absolute; left: 590px; top: 1000px; width: 100px; height: 90px; overflow: auto }
#late { position: absolute; left: 120px; top: 160px }
iframe { position: absolute; left: 440px; top: 15px; width: 320px; height: 240px; border: 0 }
</style>
<div id="pane" class="pane" tabindex="0" role="region" aria-label="Scrollable pane">
  <div style="width:850px;height:1250px" id="leaf"></div>
  <div id="inner"><div style="width:300px;height:300px"></div><button id="late">Target</button></div>
</div>
<div class="pane" id="other"><div style="width:850px;height:1250px"></div></div>
<button id="focus" onclick="this.dataset.clicked='yes'">Focus</button>`;

export async function checkScroll({
	run,
	command,
	sessions,
	scratch,
}: Harness) {
	const name = "scroll";
	sessions.add(name);
	const scope = ["--session", name];
	const cli = (...args: string[]) => run(...scope, ...args);
	const data = async (...args: string[]) =>
		JSON.parse(await run("--json", ...scope, ...args)).data;
	const failure = async (args: string[], message: RegExp) => {
		const result = await command([
			"--json",
			"--timeout",
			"800",
			...scope,
			...args,
		]);
		assert.notEqual(result.code, 0, JSON.stringify({ args, ...result }));
		assert.match(result.out + result.err, message);
	};
	const evaluate = (expression: string) => data("eval", expression);
	const positions = () =>
		evaluate(`[scrollX, scrollY, ...['pane', 'other', 'inner'].map(id => {
		const el = document.getElementById(id);
		return [el.scrollLeft, el.scrollTop];
	})]`);
	const reset = () =>
		evaluate(`scrollTo({ left: 0, top: 0, behavior: 'instant' });
	for (const id of ['pane', 'other', 'inner']) document.getElementById(id).scrollTo({ left: 0, top: 0, behavior: 'instant' });`);
	const canSeeTarget = () =>
		evaluate(`(() => {
		const target = document.getElementById('late');
		const rect = target.getBoundingClientRect();
		return document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === target;
	})()`);
	const expectScroll = async (
		args: string[],
		x: number,
		y: number,
		atBoundary = false,
	) => {
		assert.deepEqual(
			await data("scroll", ...args),
			{ scrolled: x !== 0 || y !== 0, x, y, atBoundary },
			args.join(" "),
		);
	};
	const snapshotRef = async (accessibleName: string): Promise<string> => {
		const snapshot = await data("snapshot", "-f");
		type SnapshotNode = {
			name: string;
			ref?: string;
			children?: SnapshotNode[];
		};
		const nodes: SnapshotNode[] = [...snapshot.nodes];
		for (const node of nodes) {
			if (node.name === accessibleName && node.ref) return node.ref;
			if (node.children) nodes.push(...node.children);
		}
		assert.fail(JSON.stringify({ accessibleName, nodes }));
	};
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: (request) =>
			new Response(
				html +
					(new URL(request.url).pathname === "/child"
						? ""
						: '<iframe id="child" name="child" src="/child"></iframe>'),
				{ headers: { "Content-Type": "text/html;charset=utf-8" } },
			),
	});
	try {
		await run("session", "start", name, "--url", server.url.href);
		assert.match(await run("help", "scroll"), /distance.*--selector/);
		assert.match(
			await run("help", "scrollintoview"),
			/CSS selector or element reference/,
		);
		const discovery = JSON.parse(await run("--json", "--llms-full")).data
			.commands;
		assert.deepEqual(
			discovery.find((item: { name: string }) => item.name === "scroll").flags,
			["--selector"],
		);
		assert.deepEqual(
			discovery.find((item: { name: string }) => item.name === "scrollintoview")
				.schema.args.required,
			["target"],
		);
		assert.equal(
			discovery.some((item: { name: string }) => item.name === "scrollinto"),
			false,
		);

		const [height, maxY, paneMaxX]: [number, number, number] = await evaluate(
			"[visualViewport.height,document.scrollingElement.scrollHeight-document.scrollingElement.clientHeight,document.getElementById('pane').scrollWidth-document.getElementById('pane').clientWidth]",
		);
		await expectScroll(["down", "300"], 0, 300);
		assert.deepEqual(await positions(), [0, 300, [0, 0], [0, 0], [0, 0]]);
		await expectScroll(["up", "90"], 0, -90);
		await expectScroll(["right", "70"], 70, 0);
		await expectScroll(["left", "10"], -10, 0);
		await expectScroll(["down", "10000"], 0, maxY - 210, true);
		await expectScroll(["down", "300"], 0, 0, true);
		await expectScroll(["up", "10000"], 0, -maxY, true);
		await expectScroll(["up", "300"], 0, 0, true);
		await expectScroll(["bottom"], -60, maxY, true);
		await expectScroll(["top"], 0, -maxY, true);
		await expectScroll(["40", "70"], 40, 70);
		await expectScroll(["-40", "-70"], -40, -70, true);
		await expectScroll([], 0, 300);
		await expectScroll(["down"], 0, height);
		await expectScroll(["up"], 0, -height);
		await expectScroll(["down", "0"], 0, 0);
		await reset();

		await evaluate("document.getElementById('focus').focus()");
		await expectScroll(["right", "90", "--selector", "#pane"], 90, 0);
		await expectScroll(["down", "--selector=#pane"], 0, 300);
		await expectScroll(
			["right", "10000", "--selector", "#pane"],
			paneMaxX - 90,
			0,
			true,
		);
		await expectScroll(["right", "90", "--selector", "#pane"], 0, 0, true);
		await expectScroll(["down", "90", "--selector", "#leaf"], 0, 0, true);
		assert.deepEqual(await positions(), [
			0,
			0,
			[paneMaxX, 300],
			[0, 0],
			[0, 0],
		]);
		assert.deepEqual(
			await evaluate(
				"[document.activeElement.id, !!document.querySelector('[data-clicked]')]",
			),
			["focus", false],
		);
		const beforeErrors = await positions();
		for (const [args, message] of [
			[["scroll", "down", "nope"], /distance/],
			[["scroll", "down", "-20"], /distance/],
			[["scroll", "down", "300", "extra"], /Unexpected positional/],
			[["scroll", "down", "--selector"], /Missing value/],
			[["scroll", "down", "--selector", " "], /non-empty/],
			[
				["scroll", "down", "--selector", "#pane", "--selector", "#other"],
				/Repeated option/,
			],
			[["scroll", "top", "--selector", "#pane"], /requires a direction/],
			[["scroll", "up", "50", "--selector", ".pane"], /strict mode violation/],
			[["scroll", "up", "50", "--selector", "["], /selector|token/],
			[["scroll", "up", "50", "--selector", "#missing"], /timeout|timed out/i],
			[["scroll", "@e1"], /Use scrollintoview/],
			[
				["scrollinto", "#late"],
				/Unknown command|Browser selectors cannot target/,
			],
			[["scrollintoview"], /Missing|required|received undefined/i],
			[["scrollintoview", "#late", "extra"], /Unexpected positional/],
			[["scrollintoview", ".pane"], /strict mode violation/],
			[["scrollintoview", "@e999"], /Unknown ref/],
			[["scrollintoview", "#missing"], /timeout|timed out/i],
		] as const)
			await failure([...args], message);
		assert.deepEqual(await positions(), beforeErrors);
		await evaluate(
			"const div=document.createElement('div');div.id='missing';div.className='pane';div.style.cssText='left:850px;top:1800px';div.innerHTML='<div style=\"height:2000px\"></div>';document.body.append(div)",
		);
		assert.equal(
			await evaluate("document.getElementById('missing').scrollTop"),
			0,
		);
		assert.deepEqual(await positions(), beforeErrors);
		await evaluate("document.getElementById('missing').remove()");

		await reset();
		assert.equal(await canSeeTarget(), false);
		assert.deepEqual(await data("scrollintoview", "#late"), {
			scrolled: "#late",
		});
		assert.equal(await canSeeTarget(), true);
		const visible = await positions();
		assert.ok(visible[2][1] > 0 && visible[4][1] > 0, JSON.stringify(visible));
		assert.deepEqual(await data("scrollintoview", "#late"), {
			scrolled: "#late",
		});
		assert.deepEqual(await positions(), visible);

		await reset();
		await cli("frame", "switch", "--selector", "#child");
		await expectScroll(["down", "150"], 0, 150);
		assert.deepEqual(await positions(), [0, 150, [0, 0], [0, 0], [0, 0]]);
		await reset();
		const paneRef = await snapshotRef("Scrollable pane");
		await expectScroll(["right", "90", "--selector", paneRef], 90, 0);
		assert.deepEqual(await positions(), [0, 0, [90, 0], [0, 0], [0, 0]]);
		const targetRef = await snapshotRef("Target");
		assert.deepEqual(await data("scrollintoview", targetRef), {
			scrolled: targetRef,
		});
		assert.equal(await canSeeTarget(), true);
		await cli("frame", "main");
		assert.deepEqual(await positions(), [0, 0, [0, 0], [0, 0], [0, 0]]);

		const file = join(scratch, "scroll-flow.json");
		await Bun.write(
			file,
			JSON.stringify({
				steps: [
					{ command: "scroll", input: { target: "down", distanceOrY: 120 } },
					{ command: "scroll", input: { target: "up", distanceOrY: 120 } },
					{
						command: "scroll",
						input: { target: "right", distanceOrY: 90, selector: "#other" },
					},
					{ command: "scrollintoview", input: { target: "#late" } },
				],
			}),
		);
		await cli("flow", "run", file);
		assert.equal(await canSeeTarget(), true);
		assert.deepEqual((await positions())[3], [90, 0]);
		console.log(
			"PASS: exact CSS-pixel scroll, measured boundaries, isolated containers, nested view, selected frame refs, errors and Flow",
		);
	} finally {
		server.stop(true);
		await run("session", "stop", name);
		await run("session", "remove", name, "--yes");
		sessions.delete(name);
	}
}
