import assert from "node:assert/strict";
import { join } from "node:path";
import type { Harness } from "./targets.ts";

export async function checkTabPolicy(
	{ run, command, sessions, scratch }: Harness,
	headed = false,
) {
	const name = headed ? "tab-policy-headed" : "tab-policy-headless";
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
						'</main><input id="field" aria-label="Field"><input type="checkbox" aria-label="Enable"><div id="scroll" style="width:300px;height:200px;overflow:auto"><div style="height:2000px"></div></div><script>',
					'const out=document.querySelector("main"); let ticks=0, frames=0, work=0;',
					"function frame(){out.dataset.frames=String(++frames); requestAnimationFrame(frame)} requestAnimationFrame(frame);",
					'document.addEventListener("freeze",()=>out.dataset.frozen="yes");',
					'document.addEventListener("resume",()=>out.dataset.frozen="no");',
					'document.addEventListener("measure",()=>setInterval(()=>{const start=performance.now(); while(performance.now()-start<2) work+=Math.sqrt(work+2); out.dataset.ticks=String(++ticks); void fetch("/beat?tag="+location.pathname);},60),{once:true});',
					"</script>",
				].join(""),
				{ headers: { "content-type": "text/html" } },
			);
		},
	});
	const url = (path: string) => new URL(path, site.url).href;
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
		await cli("tab", "new", url("/front"), "--name", "front");
		await cli("--tab", "front", "tab", "switch");
		await Bun.sleep(350);
		const before = await metrics("background");
		assert.equal(await focus("front"), "true");
		assert.equal(before.focus, true, JSON.stringify(before));
		assert.equal(before.visibility, "visible", JSON.stringify(before));
		const script = join(scratch, `${name}-wheel.ts`);
		await Bun.write(
			script,
			`export default async ({ page }) => { await page.mouse.move(100, 100); await page.mouse.wheel(0, 300); await page.waitForTimeout(300); };`,
		);
		await cli("--tab", "background", "run-code", "--filename", script);
		assert(
			Number(
				await cli(
					"--tab",
					"background",
					"eval",
					"document.querySelector('#scroll').scrollTop",
				),
			) > 0,
		);
		assert.equal(await cli("title"), "front");
		await keep("background", "throttled");
		console.log(JSON.stringify({ headed, before }));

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
		assert.deepEqual(
			await data(
				"--tab",
				"background",
				"form",
				"--data",
				JSON.stringify({ Field: "checked", Enable: true }),
			),
			{
				filled: [
					{ key: "Field", result: { requestedLength: 7, actualLength: 7 } },
					{ key: "Enable", result: { checked: true, changed: true } },
				],
			},
		);
		assert.equal(
			await cli("--tab", "background", "element-count", "input:checked"),
			"1",
		);
		assert.equal(
			await cli("--tab", "background", "get", "value", "#field"),
			"checked",
		);
		assert.equal(await cli("element-count", "input:checked"), "0");
		assert.equal(await cli("title"), "front");
		await fail(/not_focusable/, "--tab", "background", "focus", "#content");
		assert.equal((await metrics("background")).visibility, "hidden");
		assert.equal(await focus("front"), "true");
		const live = await keep("background", "live");
		assert.equal(live.focusEmulated, true);
		// Only the scheduling checks need continuous CPU work and network traffic.
		for (const tab of ["background", "front"])
			await cli(
				"--tab",
				tab,
				"eval",
				'document.dispatchEvent(new Event("measure"))',
			);
		const countBefore = beats.get("/background") ?? 0;
		await Bun.sleep(950);
		const liveMetrics = await metrics("background");
		const liveBeats = (beats.get("/background") ?? 0) - countBefore;
		assert(liveBeats > 2, JSON.stringify({ before, liveMetrics, liveBeats }));
		assert.equal(await focus("front"), "true");
		assert.equal(
			(await data("tab", "list")).find((tab: { active: boolean }) => tab.active)
				?.name,
			"front",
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
		const resumed = await metrics("background");
		assert.equal(resumed.frozen, "no");
		assert.equal(resumed.visibility, "hidden");
		// Chrome chooses when to run hidden timers, including after the sample.
		const nativeStart = beats.get("/background") ?? 0;
		await Bun.sleep(950);
		const nativeBeats = (beats.get("/background") ?? 0) - nativeStart;
		assert(
			nativeBeats < liveBeats / 2,
			JSON.stringify({ nativeBeats, liveBeats }),
		);
		await keep("background", "frozen");
		const beforeSwitch = beats.get("/background") ?? 0;
		await cli("--tab", "background", "tab", "switch");
		assert.equal(await cli("title"), "background");
		assert.equal(await focus("background"), "true");
		const resumeDeadline = performance.now() + 10_000;
		while ((beats.get("/background") ?? 0) <= beforeSwitch) {
			assert(
				performance.now() < resumeDeadline,
				"Foreground tab did not resume its heartbeat within 10 seconds",
			);
			await Bun.sleep(100);
		}
		assert.equal((await metrics("front")).visibility, "visible");
		await cli("fill", "#field", "awake");
		assert.equal(await cli("get", "value", "#field"), "awake");
		await cli("--tab", "front", "tab", "switch");
		const afterSwitch = await metrics("background");
		assert.equal(afterSwitch.visibility, "hidden");
		assert.equal(afterSwitch.frozen, "no");
		assert.equal(await cli("title"), "front");
		assert.equal(await focus("front"), "true");
		console.log(
			"PASS: background form kept selection and foreground, switching resumed native scheduling",
			{ headed, afterSwitch },
		);
		await cli("--tab", "background", "tab", "keep", "live");
		await cli("--tab", "background", "tab", "keep", "throttled");
		assert.equal(await cli("title"), "front");
		assert.equal((await metrics("background")).visibility, "hidden");
		console.log(
			JSON.stringify({
				headed,
				liveBeats,
				frozenBeats,
				frontBeats,
				nativeBeats,
				resumed,
				afterSwitch,
			}),
		);
	} finally {
		site.stop(true);
	}
	await run("session", "stop", name);
	sessions.delete(name);
}
