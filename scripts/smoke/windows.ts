import assert from "node:assert/strict";
import { join } from "node:path";
import type { Harness } from "./targets.ts";

type Window = {
	windowId: number;
	managed: boolean;
	tabs: Array<{ tabId: string; name?: string; active: boolean }>;
};

export async function checkWindows(
	{ run, command, sessions, scratch }: Harness,
	headed = false,
) {
	const name = headed ? "windows-headed" : "windows-headless";
	sessions.add(name);
	const root = ["--session", name];
	const cli = (...args: string[]) => run(...root, ...args);
	const data = async (...args: string[]) =>
		JSON.parse(await run("--json", ...root, ...args)).data;
	const fail = async (pattern: RegExp, ...args: string[]) => {
		const reply = await command(["--json", ...root, ...args]);
		assert.notEqual(reply.code, 0, JSON.stringify({ args, ...reply }));
		assert.match(reply.out + reply.err, pattern);
	};
	const beats = new Map<string, number>();
	const site = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			const url = new URL(request.url);
			if (url.pathname === "/beat") {
				const tag = url.searchParams.get("tag") ?? "";
				beats.set(tag, (beats.get(tag) ?? 0) + 1);
				return new Response(null, { status: 204 });
			}
			const title = url.pathname.slice(1) || "main";
			return new Response(
				[
					"<title>" +
						title +
						'</title><main id="content" data-frames="0" data-ticks="0">' +
						title +
						'</main><input id="field"><script>',
					'const out=document.querySelector("main"); let ticks=0, frames=0, work=0;',
					"function frame(){out.dataset.frames=String(++frames); requestAnimationFrame(frame)} requestAnimationFrame(frame);",
					'document.addEventListener("freeze",()=>out.dataset.frozen="yes");',
					'document.addEventListener("resume",()=>out.dataset.frozen="no");',
					'setInterval(()=>{const start=performance.now(); while(performance.now()-start<2) work+=Math.sqrt(work+2); out.dataset.ticks=String(++ticks); void fetch("/beat?tag="+location.pathname);},60);',
					"</script>",
				].join(""),
				{ headers: { "content-type": "text/html" } },
			);
		},
	});
	const url = (path: string) => new URL(path, site.url).href;
	const windows = async (): Promise<Window[]> => data("window", "list");
	const find = (rows: Window[], tab: string) =>
		rows.find((row) => row.tabs.some(({ name }) => name === tab));
	const focus = (tab: string) =>
		cli("--tab", tab, "eval", "document.hasFocus()");
	const metrics = async (tab: string) => {
		const value = await cli(
			"--tab",
			tab,
			"eval",
			"JSON.stringify({focus:document.hasFocus(),visibility:document.visibilityState,frames:Number(document.querySelector('main').dataset.frames),ticks:Number(document.querySelector('main').dataset.ticks),frozen:document.querySelector('main').dataset.frozen ?? null})",
		);
		return JSON.parse(value);
	};
	const keep = (tab: string, mode: string) =>
		data("--tab", tab, "tab", "keep", mode);
	try {
		await run(
			"session",
			"start",
			name,
			headed ? "--headed" : "--headless",
			"--url",
			url("/background"),
		);
		await cli("tab", "rename", "background");
		const initial = await windows();
		assert.equal(initial.length, 1);
		assert.equal(initial[0].managed, false);
		await fail(
			/created by window new/,
			"window",
			"close",
			String(initial[0].windowId),
		);
		await cli("tab", "new", url("/front"), "--name", "front");
		await cli(
			"--tab",
			"front",
			"page-eval",
			"page.bringToFront().then(() => true)",
		);
		await Bun.sleep(350);
		const before = await metrics("background");
		assert.equal(await focus("front"), "true");
		if (headed) assert.equal(before.focus, false, JSON.stringify(before));
		console.log(JSON.stringify({ headed, before }));
		if (!headed) await fail(/headed session/, "--tab", "background", "inspect");
		await fail(/TAB_KEEP_VISIBLE/, "--tab", "front", "tab", "keep", "frozen");
		await fail(/mode|expected|required/i, "--tab", "background", "tab", "keep");
		await fail(
			/frozen|invalid/i,
			"--tab",
			"background",
			"tab",
			"keep",
			"melted",
		);
		await cli("--tab", "background", "focus", "#field");
		await cli("--tab", "background", "type", "#field", "typed");
		assert.equal(
			await cli("--tab", "background", "get", "value", "#field"),
			"typed",
		);
		assert.equal(await cli("--tab", "front", "get", "value", "#field"), "");
		await fail(/not_focusable/, "--tab", "background", "focus", "#content");
		assert.equal((await metrics("background")).visibility, "hidden");
		assert.equal(await focus("front"), "true");
		const live = await keep("background", "live");
		assert.equal(live.focusEmulated, true);
		const countBefore = beats.get("/background") ?? 0;
		await Bun.sleep(950);
		const liveMetrics = await metrics("background");
		const liveBeats = (beats.get("/background") ?? 0) - countBefore;
		assert(liveBeats > 2, JSON.stringify({ before, liveMetrics, liveBeats }));
		assert.equal(await focus("front"), "true");
		assert.equal(
			find(await windows(), "front")?.tabs.find((tab) => tab.name === "front")
				?.active,
			true,
		);
		const frozen = await keep("background", "frozen");
		assert.equal(frozen.frozen, true);
		await fail(/TAB_NOT_ACTIVE/, "--tab", "background", "click", "#field");
		await Bun.sleep(300);
		const frozenStart = beats.get("/background") ?? 0;
		const frontStart = beats.get("/front") ?? 0;
		await Bun.sleep(950);
		const frozenBeats = (beats.get("/background") ?? 0) - frozenStart;
		const frontBeats = (beats.get("/front") ?? 0) - frontStart;
		console.log(
			JSON.stringify({
				headed,
				before,
				liveMetrics,
				liveBeats,
				frozenBeats,
				frontBeats,
			}),
		);
		assert.equal(frozenBeats, 0);
		assert(frontBeats > 2);
		assert.equal(await focus("front"), "true");
		const fallback = await keep("background", "throttled");
		assert.equal(fallback.focusEmulated, false);
		assert.equal(fallback.nativeThrottling, true);
		await Bun.sleep(1250);
		const resumed = await metrics("background");
		assert((beats.get("/background") ?? 0) > frozenStart);
		assert.equal(resumed.frozen, "no");
		assert.equal(resumed.visibility, "hidden");
		const nativeStart = beats.get("/background") ?? 0;
		await Bun.sleep(950);
		const nativeBeats = (beats.get("/background") ?? 0) - nativeStart;
		assert(
			nativeBeats < liveBeats / 2,
			JSON.stringify({ nativeBeats, liveBeats }),
		);
		const beforeFailedWindow = await windows();
		await fail(
			/invalid|cannot navigate/i,
			"window",
			"new",
			"invalid-url",
			"--name",
			"failed-window",
		);
		assert.deepEqual(await windows(), beforeFailedWindow);
		const windowA = await data(
			"window",
			"new",
			url("/window-a"),
			"--name",
			"window-a",
		);
		const newWindow = find(await windows(), "window-a");
		assert.equal(newWindow?.windowId, windowA.windowId);
		assert.equal(newWindow?.managed, true);
		assert.notEqual(windowA.windowId, initial[0].windowId);
		await fail(
			/already|已被占用/i,
			"window",
			"new",
			url("/unused"),
			"--name",
			"window-a",
		);
		await cli(
			"--tab",
			"window-a",
			"tab",
			"new",
			url("/window-extra"),
			"--name",
			"window-extra",
		);
		const joinA = await windows();
		assert.equal(find(joinA, "window-extra")?.windowId, windowA.windowId);
		const windowB = await data(
			"window",
			"new",
			url("/window-b"),
			"--name",
			"window-b",
		);
		assert.notEqual(windowB.windowId, windowA.windowId);
		assert.notEqual(windowB.windowId, initial[0].windowId);
		const key = await data("--tab", "window-a", "keydown", "Shift");
		await fail(/INPUT_HELD/, "window", "close", String(windowA.windowId));
		await cli(
			"--tab",
			"window-a",
			"--input-hold",
			key.inputHold,
			"keyup",
			"Shift",
		);
		const closed = await data("window", "close", String(windowA.windowId));
		assert.equal(closed.closedTabIds.length, 2);
		assert.equal(closed.windowClosed, true);
		assert(closed.closedTabIds.includes(windowA.tabId));
		assert.equal(find(await windows(), "window-a"), undefined);
		assert.equal(find(await windows(), "window-extra"), undefined);
		assert.equal(find(await windows(), "window-b")?.windowId, windowB.windowId);
		assert.equal(
			find(await windows(), "background")?.windowId,
			initial[0].windowId,
		);
		assert.match(
			await cli("--tab", "window-b", "get", "text", "main"),
			/window-b/,
		);
		await fail(
			/created by window new/,
			"window",
			"close",
			String(windowA.windowId),
		);
		const flow = join(scratch, `${name}.json`);
		await Bun.write(
			flow,
			JSON.stringify({
				steps: [
					{ command: "tab keep", input: { mode: "live" } },
					{ command: "tab keep", input: { mode: "throttled" } },
					{ command: "window list" },
				],
			}),
		);
		await cli("--tab", "background", "flow", "run", flow);
		let devtools: Record<string, unknown> | undefined;
		if (headed) {
			const selected = (await windows())
				.flatMap((row) => row.tabs)
				.find((tab) => tab.name === "background");
			const opened = await data("--tab", "background", "inspect");
			assert.equal(opened.tabId, selected?.tabId);
			assert.equal(opened.reused, false);
			assert.notEqual(opened.devtoolsTargetId, opened.targetId);
			const reused = await data("--tab", "background", "inspect");
			assert.equal(reused.reused, true);
			assert.equal(reused.devtoolsTargetId, opened.devtoolsTargetId);
			const separate = await data("--tab", "window-b", "inspect");
			assert.equal(separate.tabId, windowB.tabId);
			assert.notEqual(separate.targetId, opened.targetId);
			assert.notEqual(separate.devtoolsTargetId, opened.devtoolsTargetId);
			devtools = { opened, reused, separate };
		}
		console.log(
			JSON.stringify({
				headed,
				live,
				before,
				liveMetrics,
				liveBeats,
				frozen,
				frozenBeats,
				frontBeats,
				nativeBeats,
				resumed,
				initial,
				windowA,
				windowB,
				closed,
				devtools,
			}),
		);
	} finally {
		site.stop(true);
	}
	await run("session", "stop", name);
	sessions.delete(name);
}
