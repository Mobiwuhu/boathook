import assert from "node:assert/strict";
import { join } from "node:path";
import type { Harness } from "./targets.ts";

export const fixture =
	'<!doctype html><title>Input hold fixture</title><input id="field" autofocus><button id="ask" onclick="this.dataset.answer=confirm(123)">Ask</button><div style="width:600px;height:500px;background:#eee"></div><script>window.events=[];for(const type of ["keydown","keyup","mousemove","mousedown","mouseup","contextmenu"]){window.addEventListener(type,e=>{if(type==="contextmenu")e.preventDefault();const item={type,key:e.key,shift:e.shiftKey,button:e.button,buttons:e.buttons,x:e.clientX,y:e.clientY};events.push(item);document.documentElement.dataset.events=JSON.stringify(events);if(type!=="mousemove"){const k="events:"+location.search;localStorage.setItem(k,JSON.stringify([...JSON.parse(localStorage.getItem(k)||"[]"),item]));}});}</script>';

type InputEvent = {
	type: string;
	key?: string;
	shift?: boolean;
	button?: number;
	buttons?: number;
	x?: number;
	y?: number;
};

export async function checkHolds({ run, command, sessions, scratch }: Harness) {
	const navigate = Promise.withResolvers<void>();
	const resumeMove = Promise.withResolvers<void>();
	let moving = false;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (new URL(request.url).pathname === "/navigate") {
				await navigate.promise;
				return new Response(null, { status: 204 });
			}
			if (new URL(request.url).pathname === "/pending-move") {
				moving = true;
				await resumeMove.promise;
				return new Response(null, { status: 204 });
			}
			return new Response(fixture, {
				headers: { "content-type": "text/html" },
			});
		},
	});
	const name = "input-holds";
	const cli = (...args: string[]) => run("--session", name, ...args);
	const data = async (...args: string[]) =>
		JSON.parse(await run("--json", "--session", name, ...args)).data;
	const fail = async (...args: string[]) => {
		const result = await command(["--json", "--session", name, ...args]);
		assert.notEqual(result.code, 0, JSON.stringify({ args, result }));
		return JSON.parse(result.out).error.code;
	};
	const page = (tab: string, ...args: string[]) => cli("--tab", tab, ...args);
	const eventLog = "document.documentElement.dataset.events || '[]'";
	const events = async (
		tab: string,
		hold?: string,
		key?: string,
	): Promise<InputEvent[]> =>
		JSON.parse(
			await cli(
				"--tab",
				tab,
				...(hold ? ["--input-hold", hold] : []),
				"eval",
				key === undefined
					? eventLog
					: "localStorage.getItem(" +
							JSON.stringify(`events:?${key}`) +
							") || '[]'",
			),
		);
	const url = (tab: string) => new URL(`?${tab}`, server.url).href;
	const begin = async (tab: string, ...args: string[]) =>
		(await data("--tab", tab, ...args)).inputHold as string;
	const carried = (tab: string, hold: string, ...args: string[]) =>
		cli("--tab", tab, "--input-hold", hold, ...args);
	function last(list: InputEvent[], type: string, key?: string) {
		return list.findLast(
			(e) => e.type === type && (key === undefined || key === e.key),
		);
	}
	sessions.add(name);
	try {
		const discovery = JSON.parse(await run("--json", "--llms-full")).data;
		for (const path of [
			"keydown",
			"keyup",
			"mouse down",
			"mouse up",
			"input cancel",
		]) {
			const [root, action] = path.split(" ");
			const help = JSON.parse(
				await run("--json", "help", ...path.split(" ")),
			).data;
			assert.equal(help.commands[0].name, path);
			assert.ok(help.globals.includes("--input-hold"));
			const command = discovery.commands.find(
				(entry: { name: string }) => entry.name === root,
			);
			assert.deepEqual(
				(action ? command.actions[action] : command).flags,
				help.commands[0].flags,
			);
		}
		await run("session", "start", name, "--url", url("first"));
		const first = (await data("tab", "list"))[0].tabId;
		await cli("tab", "new", url("other"), "--name", "other");
		await page(first, "focus", "#field");
		await page("other", "focus", "#field");
		assert.equal(
			await fail("--tab", first, "keydown", "UnknownUsage"),
			"INVALID_KEY",
		);
		assert.equal(
			await fail("--tab", first, "keydown", "Shift", "--hold-for", "30001"),
			"INVALID_ARGUMENTS",
		);
		// The ownership checks span many CLI processes. Test expiry separately
		// below so slow process startup doesn't exhaust the default 10 seconds.
		const key = await begin(first, "keydown", "Shift", "--hold-for", "30000");
		assert.match(key, /^[a-f0-9-]{36}$/);
		assert.equal(
			last(await events(first, key), "keydown", "Shift")?.shift,
			true,
		);
		assert.equal(await fail("--tab", first, "press", "a"), "INPUT_HELD");
		assert.equal(await fail("--tab", first, "focus", "#field"), "INPUT_HELD");
		assert.equal(
			await fail(
				"--tab",
				first,
				"--input-hold",
				crypto.randomUUID(),
				"keyup",
				"Shift",
			),
			"INPUT_HELD",
		);
		assert.equal(
			await fail("--tab", "other", "--input-hold", key, "keyup", "Shift"),
			"INPUT_HOLD_NOT_FOUND",
		);
		assert.equal(
			await fail("--tab", first, "--input-hold", key, "keyup", "Alt"),
			"INPUT_HOLD_NOT_FOUND",
		);
		assert.equal(
			await fail("--tab", first, "--input-hold", key, "press", "Shift+a"),
			"INPUT_HOLD_CONFLICT",
		);
		assert.equal(
			await fail(
				"--tab",
				first,
				"--input-hold",
				key,
				"click",
				"#field",
				"--modifiers",
				"Control",
			),
			"INPUT_HOLD_CONFLICT",
		);
		assert.equal(
			await fail("--input-hold", key, "output", "read", crypto.randomUUID()),
			"COMMAND_NOT_FOUND",
		);
		assert.equal(
			await fail("--input-hold", key, "config", "inspect"),
			"INVALID_ARGUMENTS",
		);
		assert.equal(await fail("flow", "run", "another-flow"), "INPUT_HELD");
		await page("other", "press", "a");
		assert.equal(last(await events("other"), "keydown", "a")?.shift, false);
		await carried(first, key, "press", "a");
		await carried(first, key, "keyup", "Shift");
		const recorded = await events(first);
		const typed = recorded.findLast(
			(event) => event.type === "keydown" && /^[aA]$/.test(event.key ?? ""),
		);
		assert.equal(typed?.shift, true, JSON.stringify(recorded));
		assert.equal(last(recorded, "keyup", "Shift")?.shift, false);
		assert.equal(
			await fail("--tab", first, "--input-hold", key, "keyup", "Shift"),
			"INPUT_HOLD_NOT_FOUND",
		);
		console.log(
			"PASS 082/083: cross-command Shift, real modifier events, distinct tab focus, wrong caller/tab/key rejection and deterministic repeated release",
		);

		const failed = await begin(first, "keydown", "Shift");
		assert.equal(
			await fail(
				"--tab",
				first,
				"--input-hold",
				failed,
				"click",
				"#field, #ask",
			),
			"COMMAND_FAILED",
		);
		assert.equal(last(await events(first), "keyup", "Shift")?.shift, false);
		assert.equal(
			await fail("--tab", first, "--input-hold", failed, "keyup", "Shift"),
			"INPUT_HOLD_NOT_FOUND",
		);
		console.log(
			"PASS: a failed strict click releases Shift before the next caller",
		);

		await page(first, "mouse", "move", "60", "80");
		const mouse = await begin(
			first,
			"mouse",
			"down",
			"left",
			"--hold-for",
			"30000",
		);
		assert.equal(last(await events(first, mouse), "mousedown")?.buttons, 1);
		assert.equal(
			await fail("--tab", first, "mouse", "move", "100", "120"),
			"INPUT_HELD",
		);
		assert.equal(
			await fail("--tab", first, "mouse", "up", "left"),
			"INPUT_HELD",
		);
		assert.equal(
			await fail("--tab", first, "--input-hold", mouse, "click", "#field"),
			"INPUT_HOLD_CONFLICT",
		);
		assert.equal(
			await fail(
				"--tab",
				first,
				"--input-hold",
				mouse,
				"form",
				"--data",
				JSON.stringify({ field: "busy" }),
			),
			"INPUT_HOLD_CONFLICT",
		);
		// Check the public step limit independently of browser drag scheduling.
		await page("other", "mouse", "move", "80", "200", "--steps", "240");
		const independent = last(await events("other"), "mousemove");
		assert.equal(independent?.buttons, 0);
		assert.equal(independent?.x, 80);
		assert.equal(independent?.y, 200);
		await carried(first, mouse, "mouse", "move", "140", "160", "--steps", "5");
		assert.deepEqual(last(await events(first, mouse), "mousemove"), {
			type: "mousemove",
			shift: false,
			button: 0,
			buttons: 1,
			x: 140,
			y: 160,
		});
		assert.equal(
			await fail("--tab", first, "--input-hold", mouse, "mouse", "up", "right"),
			"INPUT_HOLD_NOT_FOUND",
		);
		await carried(first, mouse, "mouse", "up", "left");
		assert.deepEqual(last(await events(first), "mouseup"), {
			type: "mouseup",
			shift: false,
			button: 0,
			buttons: 0,
			x: 140,
			y: 160,
		});
		assert.equal(
			await fail("--tab", first, "--input-hold", mouse, "mouse", "up", "left"),
			"INPUT_HOLD_NOT_FOUND",
		);
		console.log(
			"PASS 085/086: real held pointer movement and matching release at destination, independent tab pointer, wrong caller/button rejection",
		);

		const both = await begin(first, "keydown", "Shift");
		await carried(first, both, "mouse", "down", "middle");
		await carried(first, both, "input", "cancel");
		assert.equal(last(await events(first), "mouseup")?.button, 1);
		assert.equal(last(await events(first), "keyup", "Shift")?.shift, false);
		const abandoned = await begin(
			first,
			"mouse",
			"down",
			"left",
			"--hold-for",
			"800",
		);
		await Bun.sleep(1000);
		assert.equal(
			await fail(
				"--tab",
				first,
				"--input-hold",
				abandoned,
				"mouse",
				"up",
				"left",
			),
			"INPUT_HOLD_NOT_FOUND",
		);
		const beforeTimeout = await events(first);
		assert.equal(last(beforeTimeout, "mouseup")?.buttons, 0);
		const timeout = await begin(first, "mouse", "down", "left");
		// Block one real move inside its event handler until the CLI deadline.
		// A long string of native drag steps is not a reliable clock on hidden tabs.
		await carried(
			first,
			timeout,
			"eval",
			`addEventListener("mousemove", () => {
          const request = new XMLHttpRequest();
          request.open("GET", "/pending-move", false);
          request.send();
        }, { once: true })`,
		);
		try {
			assert.equal(
				await fail(
					"--tab",
					first,
					"--input-hold",
					timeout,
					"--timeout",
					"1500",
					"mouse",
					"move",
					"180",
					"200",
					"--steps",
					"3",
				),
				"COMMAND_OUTCOME_UNKNOWN",
			);
			assert.ok(
				moving,
				"the mouse move must be in flight when the caller times out",
			);
		} finally {
			resumeMove.resolve();
		}
		const drained = await events(first);
		const motion = drained
			.slice(beforeTimeout.length)
			.filter((e) => e.type.startsWith("mouse"));
		assert.deepEqual(
			motion
				.filter((e) => e.type !== "mousemove")
				.map((e) => [e.type, e.button, e.buttons]),
			[
				["mousedown", 0, 1],
				["mouseup", 0, 0],
			],
		);
		assert.ok(motion.some((e) => e.type === "mousemove" && e.buttons === 1));
		assert.equal(motion.at(-1)?.type, "mouseup");
		console.log(
			"PASS: explicit cancel, abandoned receipt expiry and command-timeout cleanup",
		);

		const flow = join(scratch, "input-hold-flow.json");
		for (const reply of ["accept", "dismiss"]) {
			await Bun.write(
				flow,
				JSON.stringify({
					steps: [
						{ tab: first, command: "keydown", input: { key: "Shift" } },
						{ tab: first, command: "click", input: { selector: "#ask" } },
						{ tab: first, command: "keyup", input: { key: "Shift" } },
					],
				}),
			);
			const notice = await data("flow", "run", flow);
			assert.ok(notice.waitingForDialog && notice.dialogId && notice.actionId);
			assert.equal(await fail("--tab", first, "dialog", reply), "INPUT_HELD");
			for (const [tab, id] of [
				["other", notice.dialogId],
				[first, `d-${crypto.randomUUID()}`],
			])
				assert.equal(
					await fail("--tab", tab, "dialog", reply, "--dialog-id", id),
					"STALE_DIALOG",
				);
			const result = await data(
				"--tab",
				first,
				"dialog",
				reply,
				"--dialog-id",
				notice.dialogId,
			);
			assert.equal(result.action.status, "completed");
			assert.equal(result.action.id, notice.actionId);
			assert.equal(
				await page(
					first,
					"eval",
					'document.querySelector("#ask").dataset.answer',
				),
				String(reply === "accept"),
			);
			assert.equal(last(await events(first), "keyup", "Shift")?.shift, false);
			assert.equal(
				await fail(
					"--tab",
					first,
					"dialog",
					reply,
					"--dialog-id",
					notice.dialogId,
				),
				"STALE_DIALOG",
			);
		}
		console.log(
			"PASS: a Flow's held Shift permits only the exact pending dialog reply, then resumes and releases Shift",
		);
		await Bun.write(
			flow,
			JSON.stringify({
				steps: [
					{ tab: first, command: "keydown", input: { key: "Shift" } },
					{ tab: first, command: "mouse down", input: { button: "left" } },
					{ tab: first, command: "mouse move", input: { x: "200", y: "240" } },
					{ tab: first, command: "mouse up", input: { button: "left" } },
				],
			}),
		);
		await cli("flow", "run", flow);
		assert.equal(last(await events(first), "mousemove")?.buttons, 1);
		assert.equal(last(await events(first), "mouseup")?.buttons, 0);
		assert.equal(last(await events(first), "keyup", "Shift")?.shift, false);
		await Bun.write(
			flow,
			JSON.stringify({
				steps: [
					{ tab: first, command: "keydown", input: { key: "Alt" } },
					{ tab: first, command: "keyup", input: { key: "Shift" } },
				],
			}),
		);
		assert.equal(await fail("flow", "run", flow), "FLOW_FAILED");
		assert.ok(last(await events(first), "keyup", "Alt"));
		console.log(
			"PASS: Flow owns its hold without a CLI token and releases unfinished input at success and failure",
		);

		await Bun.write(
			flow,
			JSON.stringify({
				steps: [
					{ command: "keydown", input: { key: "Shift" } },
					{ command: "press", input: { keys: ["b"] } },
					{ command: "keyup", input: { key: "Shift" } },
					{ command: "mouse down", input: { button: "left" } },
				],
			}),
		);
		const report = await data("--tab", first, "flow", "run", flow);
		assert.equal(report.steps[0].response.data.inputHold, undefined);
		const after = await events(first);
		assert.equal(
			after.findLast(
				(event) => event.type === "keydown" && event.key?.toLowerCase() === "b",
			)?.shift,
			true,
		);
		assert.equal(after.at(-1)?.type, "mouseup");
		await page(first, "press", "c");
		assert.equal(last(await events(first), "keydown", "c")?.shift, false);
		console.log(
			"PASS: Flow shares input across steps without leaking a hold to a later caller",
		);

		const nav = await begin(first, "keydown", "Alt");
		await carried(
			first,
			nav,
			"eval",
			"void fetch('/navigate').then(()=>location.href='?after'); 'scheduled'",
		);
		// Trigger navigation after the response, independent of hidden-page timers.
		navigate.resolve();
		const deadline = performance.now() + 5000;
		while (
			(await data("tab", "list")).find(
				(tab: { tabId: string }) => tab.tabId === first,
			)?.url !== url("after")
		) {
			assert(
				performance.now() < deadline,
				"Background navigation did not commit",
			);
			await Bun.sleep(50);
		}
		assert.equal(await page(first, "eval", "location.search"), "?after");
		assert.equal(
			await fail("--tab", first, "--input-hold", nav, "keyup", "Alt"),
			"INPUT_HOLD_NOT_FOUND",
		);
		await begin(first, "keydown", "Control");
		await cli("--tab", first, "tab", "close");
		assert.equal(
			last(await events("other", undefined, "after"), "keyup", "Control")
				?.shift,
			false,
		);
		await begin("other", "keydown", "Alt");
		await run("session", "stop", name);
		await run("session", "start", name);
		assert.equal(
			last(await events("other", undefined, "other"), "keyup", "Alt")?.shift,
			false,
		);
		console.log(
			"PASS: document navigation, managed tab close and session shutdown clear input before reuse",
		);
	} finally {
		navigate.resolve();
		server.stop(true);
	}
}
