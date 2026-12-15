import assert from "node:assert/strict";
import { join } from "node:path";
import { type Harness, snapshotRefs } from "./targets.ts";

type Event = {
	pointer?: string;
	type: string;
	id: string;
	x: number;
	y: number;
	dx?: number;
	dy?: number;
	button: number;
	buttons: number;
	shift: boolean;
	alt: boolean;
	ctrl: boolean;
	key?: string;
	trusted: boolean;
	time: number;
};
type Tab = {
	tabId: string;
	openerTabId?: string;
	active: boolean;
	url: string;
};

export async function checkPointer({
	run,
	command,
	sessions,
	scratch,
}: Harness) {
	const name = "pointer";
	const scope = ["--session", name];
	const cli = (...args: string[]) => run(...scope, ...args);
	const data = async (...args: string[]) =>
		JSON.parse(await run("--json", ...scope, ...args)).data;
	const fail = async (...args: string[]) => {
		const result = await command(["--json", ...scope, ...args]);
		assert.notEqual(result.code, 0, JSON.stringify({ args, ...result }));
		return JSON.parse(result.out).error;
	};
	const read = async <T>(expression: string): Promise<T> =>
		JSON.parse(await cli("eval", expression));
	const takeEvents =
		'(() => { const data = document.documentElement.dataset; const events = JSON.parse(data.pointerEvents); data.pointerEvents = "[]"; return events; })()';
	const events = () => read<Event[]>(takeEvents);
	const tabs = (): Promise<Tab[]> => data("tab", "list");
	const fixture = Bun.file(
		new URL("../../test/fixtures/pointer.html", import.meta.url),
	);
	const destination =
		"<title>Pointer destination</title><script>document.documentElement.dataset.initialWidth=innerWidth</script><p>Destination</p>";
	const frame =
		'<base href="/nested/"><title>Pointer child</title><button id="button">Child button</button><a id="link" href="destination">Child link</a><script>document.documentElement.dataset.pointerEvents="[]";for(const type of ["dblclick","wheel"]) document.addEventListener(type,event=>{const data=document.documentElement.dataset;const events=JSON.parse(data.pointerEvents);events.push({type,id:event.target.id,x:event.clientX,y:event.clientY,trusted:event.isTrusted,dx:event.deltaX,dy:event.deltaY});data.pointerEvents=JSON.stringify(events)});</script>';
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			const path = new URL(request.url).pathname;
			if (path === "/broken")
				return Response.redirect("http://127.0.0.1:1/", 302);
			const headers = { "Content-Type": "text/html; charset=utf-8" };
			return new Response(
				path === "/frame"
					? frame
					: path.endsWith("/destination")
						? destination
						: fixture,
				{ headers },
			);
		},
	});
	sessions.add(name);
	let started = false;
	try {
		for (const [path, flags] of [
			[["click"], ["--new-tab", "--button", "--modifiers", "--human"]],
			[["dblclick"], ["--button", "--modifiers", "--human"]],
			[
				["gesture", "drag"],
				["--to", "--human", "--input-mode"],
			],
			[
				["gesture", "swipe"],
				["--distance", "--speed"],
			],
			[["gesture", "long-press"], ["--duration"]],
			[["gesture", "double-tap"], []],
			[["tap"], []],
			[["hover"], ["--duration"]],
			[
				["mouse", "move"],
				["--steps", "--duration"],
			],
			[["mouse", "wheel"], []],
		] as const) {
			const help = JSON.parse(await run("--json", "help", ...path)).data
				.commands[0];
			assert.equal(help.name, path.join(" "));
			for (const flag of flags)
				assert.ok(help.flags.includes(flag), JSON.stringify(help));
			const discovery = JSON.parse(await run("--json", "--llms-full")).data;
			const item = discovery.commands.find(
				(item: { name: string }) => item.name === path[0],
			);
			const leaf = path.length === 1 ? item : item.actions[path[1]];
			assert.deepEqual([...leaf.flags].sort(), [...help.flags].sort());
		}
		await run("session", "start", name, "--url", server.url.href);
		started = true;
		await cli("viewport", "set", "820", "620");
		const hoverStart = performance.now();
		await cli("hover", "#button", "--duration", "120");
		assert.ok(performance.now() - hoverStart >= 120);
		assert.ok(
			(await events()).some(
				(e) => e.type === "pointermove" && e.id === "button" && e.trusted,
			),
		);
		await fail("hover", "#button", "--duration", "-20");
		await fail("hover", "#button", "--duration", "5", "--duration", "10");
		await fail("hover", "#button", "extra");
		await fail("gesture", "drag", "#drag");
		await fail("gesture", "drag", "#drag", "--to", "#drop", "--to", "#drop");
		await fail("tap");
		await fail("tap", "#button", "extra");
		await fail("click", "#button", "--input-mode", "smooth", "--human");
		await fail(
			"gesture",
			"drag",
			"#drag",
			"--to",
			"#drop",
			"--input-mode",
			"instant",
			"--human",
		);
		await fail("mouse", "move", "1", "2", "--input-mode", "instant", "--human");
		await fail("drag", "#drag", "#drop");
		const touches = async () =>
			(await events()).filter(
				(e) =>
					e.type === "touchstart" ||
					e.type === "touchend" ||
					e.type === "touchcancel",
			);
		await cli("tap", "#button");
		const tap = await events();
		assert.deepEqual(
			tap
				.filter((e) =>
					["pointerdown", "touchstart", "pointerup", "touchend"].includes(
						e.type,
					),
				)
				.map((e) => [e.type, e.id, e.trusted, e.pointer]),
			[
				["pointerdown", "button", true, "touch"],
				["touchstart", "button", true, undefined],
				["pointerup", "button", true, "touch"],
				["touchend", "button", true, undefined],
			],
		);
		await cli("gesture", "double-tap", "#button");
		assert.deepEqual(
			(await touches()).map((e) => e.type),
			["touchstart", "touchend", "touchstart", "touchend"],
		);
		await cli("gesture", "long-press", "#button", "--duration", "100");
		const held = await touches();
		assert.equal(held.length, 2);
		assert.ok(held[1].time - held[0].time >= 90);
		await cli(
			"gesture",
			"swipe",
			"right",
			"#mouse-area",
			"--distance",
			"35",
			"--speed",
			"fast",
		);
		assert.deepEqual(
			(await touches()).map((e) => e.type),
			["touchstart", "touchend"],
		);
		await cli("eval", "document.getElementById('cover').hidden = false");
		await fail("--timeout", "500", "tap", "#button");
		assert.equal((await touches()).length, 0);
		await cli("eval", "document.getElementById('cover').hidden = true");
		await cli("viewport", "set", "--device", "iPhone 14");
		await cli("tap", "#button");
		assert.deepEqual(
			(await touches()).map((e) => e.id),
			["button", "button"],
		);
		await cli("viewport", "set", "820", "620");
		console.log(
			"PASS 064/089: measured hover, desktop and mobile trusted touch, covered target, double tap, long press, swipe and malformed inputs",
		);
		const source = (await tabs())[0].tabId;
		const dragNodes = snapshotRefs((await data("snapshot", "-i")).nodes);
		const ref = (name: string) =>
			dragNodes.find((node: { name: string }) => node.name === name)?.ref;
		assert.ok(ref("Source") && ref("Target"));
		await cli(
			"gesture",
			"drag",
			ref("Source"),
			"--to",
			ref("Target"),
			"--steps",
			"5",
		);
		const refDrag = await events();
		assert.ok(refDrag.some((e) => e.type === "pointerdown" && e.id === "drag"));
		assert.ok(refDrag.some((e) => e.type === "pointerup" && e.id === "drop"));
		await fail(
			"--timeout",
			"650",
			"gesture",
			"long-press",
			"#button",
			"--duration",
			"2500",
		);
		const canceled = await touches();
		assert.deepEqual(
			canceled.map((e) => e.type),
			["touchstart", "touchcancel"],
		);
		console.log(
			"PASS: drag uses both original references and long-press timeout dispatches touchcancel before the next input",
		);
		const snapshot = await data("snapshot", "-i");
		const button = snapshotRefs(snapshot.nodes).find(
			(node: { name: string }) => node.name === "Action button",
		).ref;
		await cli("dblclick", button);
		const doubleEvents = await events();
		assert.equal(
			doubleEvents.filter((event) => event.type === "click").length,
			2,
		);
		assert.equal(
			doubleEvents.filter(
				(event) =>
					event.type === "dblclick" && event.id === "button" && event.trusted,
			).length,
			1,
		);
		await cli("dblclick", "#button");
		assert.ok(
			(await events()).some(
				(event) => event.type === "dblclick" && event.id === "button",
			),
		);
		console.log(
			"PASS 065: strict CSS and snapshot targets receive a trusted mouse double-click",
		);

		await cli("click", "#button", "--button", "right");
		assert.ok(
			(await events()).some(
				(event) =>
					event.button === 2 && event.type === "contextmenu" && event.trusted,
			),
		);
		await cli("click", "#button", "--button", "middle");
		assert.ok(
			(await events()).some(
				(event) =>
					event.button === 1 && event.type === "auxclick" && event.trusted,
			),
		);
		const middle = await data("click", "#middle-popup", "--button", "middle");
		const popup = (await tabs()).find((tab) =>
			middle.openedTabIds?.includes(tab.tabId),
		);
		assert.ok(popup, JSON.stringify({ middle, tabs: await tabs() }));
		assert.equal(popup.openerTabId, source);
		assert.ok(middle.openedTabIds?.includes(popup.tabId));
		assert.equal(
			await cli("--tab", popup.tabId, "title"),
			"Pointer destination",
		);
		await cli("--tab", popup.tabId, "tab", "close");
		await cli("--tab", source, "tab", "switch");
		console.log(
			"PASS 066: context menu and auxiliary click events, middle-click popup tied to opener tab",
		);

		await cli("click", "#button", "--modifiers", "ctrl+SHIFT");
		const withModifiers = await events();
		assert.ok(
			withModifiers.some(
				(event) => event.type === "pointerdown" && event.ctrl && event.shift,
			),
		);
		assert.ok(
			withModifiers.some(
				(event) => event.type === "keyup" && event.key === "Shift",
			),
		);
		await cli("click", "#button");
		assert.ok(
			(await events()).some(
				(event) => event.type === "click" && !event.ctrl && !event.shift,
			),
		);
		await cli("mouse", "move", "350", "260");
		await events();
		assert.ok(
			await fail(
				"--timeout",
				"400",
				"click",
				"#button",
				"--human",
				"--duration",
				"1000",
				"--modifiers",
				"shift",
			),
		);
		const timedOut = await events();
		assert.ok(
			timedOut.some(
				(event) => event.type === "keydown" && event.key === "Shift",
			),
		);
		assert.ok(
			timedOut.some((event) => event.type === "keyup" && event.key === "Shift"),
		);
		assert.equal(
			timedOut.some((event) => event.type === "pointerdown"),
			false,
		);
		await cli("click", "#button");
		assert.ok(
			(await events()).some((event) => event.type === "click" && !event.shift),
		);
		console.log(
			"PASS 067: modifiers on native events and key release after normal and interrupted motion",
		);

		await cli("mouse", "move", "350", "260");
		await events();
		await cli(
			"click",
			"#button",
			"--human",
			"--steps",
			"8",
			"--duration",
			"160",
		);
		const path = (await events()).filter(
			(event) => event.type === "pointermove",
		);
		assert.equal(path.length, 8);
		assert.equal(path.at(-1)?.id, "button");
		assert.ok(path[7].time - path[0].time >= 100);
		assert.ok(
			Math.abs(path[1].x - path[0].x) < Math.abs(path[4].x - path[3].x),
		);
		await cli(
			"gesture",
			"drag",
			"#drag",
			"--to",
			"#drop",
			"--input-mode",
			"smooth",
			"--steps",
			"8",
			"--duration",
			"160",
		);
		const drag = await events();
		assert.equal(
			drag.some((event) => event.type === "dragstart"),
			false,
			JSON.stringify(drag),
		);
		const dragMoves = drag.filter(
			(event) => event.type === "pointermove" && event.buttons === 1,
		);
		assert.equal(dragMoves.length, 8, JSON.stringify(drag));
		assert.ok(dragMoves.every((event) => event.trusted));
		assert.equal(dragMoves.at(-1)?.id, "drop");
		assert.ok(
			drag.some(
				(event) =>
					event.type === "pointerup" &&
					event.id === "drop" &&
					event.buttons === 0,
			),
		);
		assert.ok(
			await fail(
				"--timeout",
				"500",
				"gesture",
				"drag",
				"#drag",
				"--to",
				"#missing-drop",
				"--human",
			),
		);
		const interruptedDrag = await events();
		assert.ok(
			interruptedDrag.some(
				(event) => event.type === "pointerdown" && event.id === "drag",
			),
		);
		assert.ok(
			interruptedDrag.some(
				(event) => event.type === "pointerup" && event.buttons === 0,
			),
		);
		await cli("mouse", "move", "220", "260");
		assert.ok(
			(await events()).some(
				(event) => event.type === "pointermove" && event.buttons === 0,
			),
		);
		await cli("gesture", "drag", "#drag-html", "--to", "#drop-html", "--human");
		const nativeDrag = await events();
		assert.ok(
			nativeDrag.some(
				(event) => event.type === "dragstart" && event.id === "drag-html",
			),
		);
		assert.ok(
			nativeDrag.some(
				(event) => event.type === "drop" && event.id === "drop-html",
			),
		);
		assert.ok(
			await fail(
				"--timeout",
				"600",
				"gesture",
				"drag",
				"#drag-html",
				"--to",
				"#drop-html",
				"--steps",
				"16",
				"--duration",
				"1600",
			),
		);
		const canceledNativeDrag = await events();
		assert.ok(
			canceledNativeDrag.some(
				(event) => event.type === "dragstart" && event.id === "drag-html",
			),
		);
		assert.ok(
			canceledNativeDrag.some(
				(event) => event.type === "dragend" && event.id === "drag-html",
			),
		);
		assert.equal(
			canceledNativeDrag.some((event) => event.type === "drop"),
			false,
		);
		console.log(
			"PASS 068/088: eased click steps, timed drag, real held-button events and cancellation cleanup",
		);

		await cli("mouse", "move", "40", "200");
		await events();
		assert.deepEqual(
			await data(
				"mouse",
				"move",
				"180.5",
				"250.25",
				"--steps",
				"8",
				"--duration",
				"120",
			),
			{ moved: true, x: 180.5, y: 250.25 },
		);
		const moves = (await events()).filter(
			(event) => event.type === "pointermove",
		);
		assert.equal(moves.length, 8);
		assert.equal(moves.at(-1)?.id, "mouse-area");
		assert.equal(moves.at(-1)?.x, 180.5);
		assert.equal(moves.at(-1)?.y, 250.25);
		assert.ok(moves.every((event) => event.trusted));
		await data("mouse", "move", "-3", "20");
		await cli("mouse", "move", "180", "250");
		for (const args of [["0", "19.5"], ["-30", "0"], []]) {
			const deltaY = Number(args[0] ?? 100),
				deltaX = Number(args[1] ?? 0);
			assert.deepEqual(await data("mouse", "wheel", ...args), {
				scrolled: true,
				deltaX,
				deltaY,
			});
			const wheel = (await events()).find((event) => event.type === "wheel");
			assert.ok(wheel);
			assert.deepEqual(
				[wheel.id, wheel.x, wheel.y, wheel.dx, wheel.dy, wheel.trusted],
				["mouse-area", 180, 250, deltaX, deltaY, true],
			);
		}
		console.log(
			"PASS 084/087: fractional viewport coordinates, eight real moves, zero and signed wheel deltas at the tracked position",
		);

		for (const args of [
			["click", "#button", "--button", "bad"],
			["click", "#button", "--modifiers", "shift,"],
			["click", "#button", "--button", "right", "--button", "left"],
			["click", "#link", "--new-tab", "--button", "left"],
			["mouse", "move", "0", "NaN"],
			["mouse", "move", "0", "1", "--steps", "241"],
			["mouse", "move", "0", "1", "--duration", "-1"],
			["mouse", "wheel", "1", "1", "2"],
		])
			assert.equal((await fail(...args)).code, "INVALID_ARGUMENTS");
		await cli("eval", "document.getElementById('cover').hidden=false");
		assert.ok(await fail("--timeout", "400", "dblclick", "#button"));
		assert.equal(
			(await events()).some((event) => event.type === "pointerdown"),
			false,
		);
		await cli("eval", "document.getElementById('cover').hidden=true");
		for (const target of ["#empty-link", "#non-http", "#failed-link"])
			assert.ok(await fail("--timeout", "4000", "click", target, "--new-tab"));
		assert.equal((await tabs()).length, 1);
		const link = snapshotRefs((await data("snapshot")).nodes).find(
			(node: { name: string }) => node.name === "Destination link",
		).ref;
		const direct = await data("click", link, "--new-tab");
		const [newId] = direct.openedTabIds;
		assert.equal(direct.action.tabId, source);
		assert.equal(direct.activeTabId, newId);
		assert.equal(await cli("title"), "Pointer destination");
		assert.equal(
			await cli("eval", "document.documentElement.dataset.initialWidth"),
			"820",
		);
		assert.equal(
			await cli("--tab", source, "eval", "document.body.dataset.linkClicked"),
			"undefined",
		);
		assert.equal(
			(await tabs()).find((tab) => tab.tabId === newId)?.openerTabId,
			source,
		);
		const hidden = await data(
			"--tab",
			source,
			"click",
			"#hidden-link",
			"--new-tab",
		);
		assert.equal(hidden.activeTabId, newId);
		assert.equal(
			(await tabs()).find((tab) => tab.tabId === hidden.openedTabIds[0])
				?.openerTabId,
			source,
		);
		await cli("--tab", source, "frame", "switch", "--selector", "#child");
		await cli("--tab", source, "dblclick", "#button");
		assert.ok(
			JSON.parse(await cli("--tab", source, "eval", takeEvents)).some(
				(event: Event) => event.type === "dblclick" && event.trusted,
			),
		);
		// Unhandled wheel deltas can scroll the parent, shifting the iframe.
		for (const dy of [10, -12, 8]) {
			const childRect = JSON.parse(
				await cli(
					"--tab",
					source,
					"page-eval",
					"await page.locator('#child').boundingBox()",
				),
			);
			await cli(
				"--tab",
				source,
				"mouse",
				"move",
				String(childRect.x + 65),
				String(childRect.y + 70),
			);
			await cli("--tab", source, "mouse", "wheel", String(dy), "3");
			const childEvents: Event[] = JSON.parse(
				await cli("--tab", source, "eval", takeEvents),
			);
			assert.deepEqual(
				childEvents
					.filter((event) => event.type === "wheel")
					.map(({ x, y, dy, dx, trusted }) => [x, y, dy, dx, trusted]),
				[[65, 70, dy, 3, true]],
			);
		}
		assert.equal(await cli("title"), "Pointer destination");
		const frameLink = await data(
			"--tab",
			source,
			"click",
			"#link",
			"--new-tab",
		);
		assert.ok(
			(await tabs())
				.find((tab) => tab.tabId === frameLink.openedTabIds[0])
				?.url.endsWith("/nested/destination"),
		);
		assert.equal(frameLink.activeTabId, newId);
		console.log(
			"PASS 019: managed new tab, relative frame URLs, inherited viewport, pinned source, failed navigation rollback and no click handler",
		);

		await cli("--tab", source, "frame", "main");
		const flow = join(scratch, "pointer.json");
		await Bun.write(
			flow,
			JSON.stringify({
				steps: [
					{
						command: "mouse move",
						input: { x: 180, y: 250, steps: 4, duration: 80 },
					},
					{ command: "mouse wheel", input: { dy: 20, dx: -1 } },
					{
						command: "gesture drag",
						input: { source: "#drag", to: "#drop", steps: 5, duration: 80 },
					},
					{ command: "hover", input: { target: "#button", duration: 10 } },
					{ command: "tap", input: { target: "#button" } },
					{
						command: "dblclick",
						input: { selector: "#button", modifiers: "shift" },
					},
					{ command: "click", input: { selector: "#link", newTab: true } },
				],
			}),
		);
		await cli("--tab", source, "flow", "run", flow);
		const flowEvents: Event[] = JSON.parse(
			await cli("--tab", source, "eval", takeEvents),
		);
		assert.ok(
			flowEvents.some((e) => e.type === "pointerup" && e.id === "drop"),
		);
		assert.ok(
			flowEvents.some((e) => e.type === "touchstart" && e.id === "button"),
		);
		assert.ok(
			flowEvents.some(
				(event: Event) =>
					event.type === "wheel" && event.dy === 20 && event.dx === -1,
			),
		);
		assert.ok(
			flowEvents.some(
				(event: Event) => event.type === "dblclick" && event.shift,
			),
		);
		console.log(
			"PASS: command help, JSON discovery, invalid inputs, and matching Flow actions",
		);
	} finally {
		server.stop(true);
		if (started) await run("session", "stop", name);
	}
}
