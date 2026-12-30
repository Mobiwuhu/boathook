import assert from "node:assert/strict";
import { sendPayload } from "../../packages/core/src/ipc/client.ts";
import { type Harness, requiredRef, snapshotRefs } from "./targets.ts";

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

export async function checkPointer(
	{ run, command, sessions }: Harness,
	endpoint: (name: string) => Promise<{ socketPath: string; token: string }>,
) {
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
	const wheelReceived =
		"JSON.parse(document.documentElement.dataset.pointerEvents).some(event => event.type === 'wheel')";
	const events = () => read<Event[]>(takeEvents);
	const tabs = (): Promise<Tab[]> => data("tab", "list");
	const fixture = Bun.file(
		new URL("../../test/fixtures/pointer.html", import.meta.url),
	);
	const destination =
		"<title>Pointer destination</title><script>document.documentElement.dataset.initialWidth=innerWidth</script><p>Destination</p>";
	const frame =
		'<title>Pointer child</title><button id="button">Child button</button><script>document.documentElement.dataset.pointerEvents="[]";for(const type of ["dblclick","wheel","touchstart","touchend"]) document.addEventListener(type,event=>{const data=document.documentElement.dataset;const events=JSON.parse(data.pointerEvents);events.push({type,id:event.target.id,x:event.clientX,y:event.clientY,trusted:event.isTrusted,dx:event.deltaX,dy:event.deltaY});data.pointerEvents=JSON.stringify(events)});</script>';
	let releaseStep: (() => void) | undefined;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const path = new URL(request.url).pathname;
			if (path === "/first-step") {
				await new Promise<void>((resolve) => {
					releaseStep = resolve;
				});
				return new Response(null, { status: 204 });
			}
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
			[["click"], ["--button", "--modifiers", "--steps"]],
			[["dblclick"], ["--button", "--modifiers", "--steps"]],
			[
				["gesture", "drag"],
				["--to", "--steps"],
			],
			[
				["gesture", "swipe"],
				["--distance", "--speed"],
			],
			[["gesture", "long-press"], ["--duration"]],
			[["gesture", "double-tap"], []],
			[["gesture", "tap"], []],
			[["hover"], ["--duration"]],
			[["mouse", "move"], ["--steps"]],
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
		await fail("gesture", "tap");
		await fail("gesture", "tap", "#button", "extra");
		await fail("click", "#button", "--duration", "10", "--duration", "20");
		await fail("gesture", "drag", "#drag", "--to", "#drop", "--steps", "0");
		await fail("drag", "#drag", "#drop");
		const touches = async () =>
			(await events()).filter(
				(e) =>
					e.type === "touchstart" ||
					e.type === "touchend" ||
					e.type === "touchcancel",
			);
		await cli("gesture", "tap", "#button");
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
		assert.ok(held[0] && held[1]);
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
		await fail("--timeout", "500", "gesture", "tap", "#button");
		assert.equal((await touches()).length, 0);
		await cli("eval", "document.getElementById('cover').hidden = true");
		await cli("viewport", "set", "--device", "iPhone 14");
		await cli("gesture", "tap", "#button");
		assert.deepEqual(
			(await touches()).map((e) => e.id),
			["button", "button"],
		);
		await cli("viewport", "set", "820", "620");
		console.log(
			"PASS 064/089: measured hover, desktop and mobile trusted touch, covered target, double tap, long press, swipe and malformed inputs",
		);
		const source = (await tabs())[0]?.tabId;
		assert.ok(source);
		const dragNodes = (await data("snapshot", "-i")).nodes;
		await cli(
			"gesture",
			"drag",
			requiredRef(dragNodes, "Source"),
			"--to",
			requiredRef(dragNodes, "Target"),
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
		const button = requiredRef(snapshot.nodes, "Action button");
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
		await fail("--timeout", "400", "click", "#missing", "--modifiers", "shift");
		assert.deepEqual(
			(await events()).filter((e) => e.key === "Shift").map((e) => e.type),
			["keydown", "keyup"],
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
		await cli("click", "#button", "--steps", "8");
		const path = (await events()).filter(
			(event) => event.type === "pointermove",
		);
		assert.equal(path.length, 8);
		assert.equal(path.at(-1)?.id, "button");
		assert.ok(
			path.every((event, i) => {
				const previous = path[i - 1];
				return event.trusted && (i === 0 || (previous && event.x < previous.x));
			}),
		);
		await cli("gesture", "drag", "#drag", "--to", "#drop", "--steps", "8");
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
		// The deadline includes source actionability. Allow slow runners to press
		// the mouse before the permanently hidden drop target forces a timeout.
		const dragError = await fail(
			"--timeout",
			"5000",
			"gesture",
			"drag",
			"#drag",
			"--to",
			"#missing-drop",
		);
		const interruptedDrag = (await events()).filter(
			(e) => e.type === "pointerdown" || e.type === "pointerup",
		);
		assert.match(
			JSON.stringify(dragError),
			/COMMAND_OUTCOME_UNKNOWN|timeout|timed out/i,
		);
		assert.deepEqual(
			interruptedDrag.map((e) => [e.type, e.buttons, e.trusted]),
			[
				["pointerdown", 1, true],
				["pointerup", 0, true],
			],
			JSON.stringify({ dragError, interruptedDrag }),
		);
		assert.equal(interruptedDrag[0]?.id, "drag");
		await cli("mouse", "move", "220", "260");
		assert.ok(
			(await events()).some(
				(event) => event.type === "pointermove" && event.buttons === 0,
			),
		);
		await cli(
			"gesture",
			"drag",
			"#drag-html",
			"--to",
			"#drop-html",
			"--steps",
			"12",
		);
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
		const stationary = await data("mouse", "down");
		await cli("--input-hold", stationary.inputHold, "input", "cancel");
		assert.equal(
			(await events()).some((e) => e.key === "Escape"),
			false,
		);
		// A second cold CLI can take longer than the 1200 ms hold on Intel CI.
		// Prepare its move before pressing. Keep the explicit cancel path entirely CLI.
		const { commandCall } = await import("../../apps/cli/src/cli/operands.ts");
		const move = ["mouse", "move", "360", "510", "--steps", "12"];
		const request = commandCall(move);
		const { socketPath, token } = await endpoint(name);
		for (const cancel of [true, false]) {
			await cli("mouse", "move", "70", "510");
			const { inputHold } = await data(
				"mouse",
				"down",
				"left",
				"--hold-for",
				cancel ? "5000" : "1200",
			);
			assert.ok(inputHold);
			if (cancel) {
				await cli("--input-hold", inputHold, ...move);
				await cli("--input-hold", inputHold, "input", "cancel");
			} else {
				const moved = await sendPayload(
					socketPath,
					{ ...request, token, inputHold },
					5000,
				);
				assert.ok(moved.ok && "data" in moved, JSON.stringify(moved));
				assert.deepEqual(moved.data, { moved: true, x: 360, y: 510 });
				await Bun.sleep(1350);
			}
			const aborted = await events();
			for (const type of ["dragstart", "dragend"])
				assert.ok(
					aborted.some((e) => e.type === type && e.id === "drag-html"),
					JSON.stringify(aborted),
				);
			assert.ok(!aborted.some((e) => e.type === "drop"));
		}
		console.log(
			"PASS 068/088: trusted stepped clicks and drags, no drop on cancel or expiry",
		);

		await cli("mouse", "move", "40", "200");
		await events();
		assert.deepEqual(
			await data("mouse", "move", "180.5", "250.25", "--steps", "8"),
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

		// A script and the CLI share the physical page's pointer. Block only
		// step one so Chrome acknowledges it after the CLI has timed out.
		await cli("run-code", "await page.mouse.move(140, 200)");
		await events();
		await cli(
			"eval",
			`addEventListener("mousemove", () => {
			const request = new XMLHttpRequest();
			request.open("GET", "/first-step", false);
			request.send();
		}, { once: true })`,
		);
		try {
			const error = await fail(
				"--timeout",
				"1500",
				"mouse",
				"move",
				"260",
				"200",
				"--steps",
				"3",
			);
			assert.equal(error.code, "COMMAND_OUTCOME_UNKNOWN");
			assert.ok(
				releaseStep,
				"Chrome must receive the first move before timeout",
			);
		} finally {
			releaseStep?.();
		}
		await cli("mouse", "move", "120", "200", "--steps", "2");
		assert.deepEqual(
			(await events())
				.filter((e) => e.type === "pointermove")
				.map((e) => [e.x, e.y, e.trusted]),
			[
				[180, 200, true],
				[150, 200, true],
				[120, 200, true],
			],
		);
		console.log(
			"PASS: cancelled mouse steps stay unsent and the next move starts at the last dispatched point",
		);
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
			await cli("--timeout", "5000", "wait", "--fn", wheelReceived);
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
			["mouse", "move", "0", "NaN"],
			["mouse", "move", "0", "1", "--steps", "241"],
			["mouse", "move", "0", "1", "--duration", "10"],
			["click", "#button", "--button", "back"],
			["dblclick", "#button", "--button", "forward"],
			["gesture", "drag", "#drag", "--to", "#drop", "--duration", "40"],
			["dblclick", "#button", "--duration", "40"],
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
		assert.equal((await tabs()).length, 1);
		await cli("tab", "new", new URL("/destination", server.url).href);
		assert.equal(
			await cli("eval", "document.documentElement.dataset.initialWidth"),
			"820",
		);
		await cli("--tab", source, "frame", "switch", "--selector", "#child");
		const child = snapshotRefs(
			(await data("--tab", source, "snapshot", "-i")).nodes,
		).find((node: { name: string }) => node.name === "Child button");
		assert.ok(child);
		await cli("--tab", source, "gesture", "tap", child.ref);
		const touchEvents: Event[] = JSON.parse(
			await cli("--tab", source, "eval", takeEvents),
		);
		assert.deepEqual(
			touchEvents.map(({ type, id, trusted }) => [type, id, trusted]),
			[
				["touchstart", "button", true],
				["touchend", "button", true],
			],
		);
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
					"run-code",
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
			await cli(
				"--tab",
				source,
				"--timeout",
				"5000",
				"wait",
				"--fn",
				wheelReceived,
			);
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
		console.log(
			"PASS: tab new inherits viewport, targeted frame double-click and wheel keep the default tab",
		);

		await cli("--tab", source, "frame", "main");
		const sourcePage = (...args: string[]) =>
			cli("--timeout", "60000", "--tab", source, ...args);
		await sourcePage("mouse", "move", "180", "250", "--steps", "4");
		await sourcePage("mouse", "wheel", "20", "-1");
		await sourcePage(
			"gesture",
			"drag",
			"#drag",
			"--to",
			"#drop",
			"--steps",
			"5",
		);
		await sourcePage("hover", "#button", "--duration", "10");
		await sourcePage("gesture", "tap", "#button");
		await sourcePage("dblclick", "#button", "--modifiers", "shift");
		await sourcePage("click", "#button", "--steps", "4");
		assert.equal(await cli("title"), "Pointer destination");
		const inputEvents: Event[] = JSON.parse(
			await cli("--tab", source, "eval", takeEvents),
		);
		assert.ok(
			inputEvents.some((e) => e.type === "pointerup" && e.id === "drop"),
		);
		assert.ok(
			inputEvents.some((e) => e.type === "touchstart" && e.id === "button"),
		);
		assert.ok(
			inputEvents.some(
				(event: Event) =>
					event.type === "wheel" && event.dy === 20 && event.dx === -1,
			),
		);
		const double = inputEvents.findIndex(
			(e) => e.type === "dblclick" && e.shift && e.trusted,
		);
		assert.ok(double >= 0);
		assert.deepEqual(
			inputEvents
				.slice(double + 1)
				.filter((e) => e.type === "click")
				.map((e) => [e.id, e.shift, e.trusted]),
			[["button", false, true]],
		);
		console.log(
			"PASS: command help, JSON discovery, invalid inputs, and targeted actions",
		);
	} finally {
		server.stop(true);
		if (started) await run("session", "stop", name);
	}
}
