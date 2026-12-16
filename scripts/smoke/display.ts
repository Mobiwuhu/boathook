import assert from "node:assert/strict";
import { join } from "node:path";
import type { Harness } from "./targets.ts";

const read =
	"[innerWidth,innerHeight,devicePixelRatio,navigator.maxTouchPoints,/iPhone/.test(navigator.userAgent),screen.width,screen.height]";
const phone = [390, 844, 3, 5, true, 390, 844];
const wide = [1920, 1080, 1, 0, false, 1920, 1080];
const desktop = [1440, 900, 1, 0, false, 1440, 900];
const html = `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>Display</title>
<style>body{margin:0;height:1600px}button{position:absolute;left:30px;top:270px;width:120px;height:50px}</style>
<body><script>document.body.dataset.first=JSON.stringify(${read})</script>
<button onclick="window.open('/popup','_blank')">Popup</button></body>`;

export async function checkDisplay({
	run,
	command,
	sessions,
	scratch,
}: Harness) {
	const name = "display";
	sessions.add(name);
	const scope = ["--session", name];
	const cli = (...args: string[]) => run(...scope, ...args);
	const data = async (...args: string[]) =>
		JSON.parse(await run("--json", ...scope, ...args)).data;
	const current = (tab: string) => data("--tab", tab, "eval", read);
	const first = (tab: string) =>
		data("--tab", tab, "eval", "JSON.parse(document.body.dataset.first)");
	const failed = async (...args: string[]) => {
		const res = await command(["--json", ...scope, ...args]);
		assert.notEqual(res.code, 0, JSON.stringify({ args, ...res }));
		return res.out + res.err;
	};
	const requests = new Map<string, string>();
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			requests.set(
				new URL(request.url).pathname,
				request.headers.get("user-agent") ?? "",
			);
			return new Response(html, {
				headers: { "Content-Type": "text/html", "Cache-Control": "no-store" },
			});
		},
	});
	const url = (path: string) => new URL(path, server.url).href;
	const add = (tab: string) => cli("tab", "new", url(tab), "--name", tab);
	const report = (tab: string) => data("--tab", tab, "viewport", "get");
	async function captures(
		tab: string,
		width: number,
		height: number,
		dpr: number,
	) {
		const state = await report(tab);
		const path = join(scratch, "display.png");
		let lastId: string | undefined;
		for (const [kind, args, x, y, w, h] of [
			["viewport", [], 0, 0, width, height],
			["full", ["--full"], 0, 0, width, 1600],
			["element", ["--selector", "button"], 30, 270, 120, 50],
		] as const) {
			const shot = await data(
				"--tab",
				tab,
				"screenshot",
				"take",
				"--out",
				path,
				...args,
			);
			assert.equal(shot.kind, kind);
			assert.equal(
				shot.usable,
				true,
				shot.usable
					? undefined
					: JSON.stringify({
							tab,
							kind,
							shot,
							state,
							after: await report(tab),
						}),
			);
			assert.match(shot.tabId, /^t-/);
			assert(shot.screenshotId && shot.screenshotId !== lastId);
			lastId = shot.screenshotId;
			assert.deepEqual(shot.css, { x, y, width: w, height: h });
			const bytes = Buffer.from(await Bun.file(path).arrayBuffer());
			const actual = {
				width: bytes.readUInt32BE(16),
				height: bytes.readUInt32BE(20),
			};
			assert.deepEqual(shot.pixels, actual);
			assert.deepEqual(actual, { width: w * dpr, height: h * dpr });
			assert.deepEqual(await report(tab), state);
		}
	}
	try {
		const catalog = async (...args: string[]) =>
			JSON.parse(await run("--json", "devices", ...args)).data;
		const all = await catalog("list");
		const found = await catalog("search", "iphone 14");
		const info = await catalog("info", "iPhone 14");
		assert.deepEqual(
			found.find((d: { name: string }) => d.name === "iPhone 14"),
			info,
		);
		assert.deepEqual(
			all.find((d: { name: string }) => d.name === "iPhone 14"),
			info,
		);
		assert.deepEqual(
			[
				info.width,
				info.height,
				info.dpr,
				info.touchPoints,
				info.mobile,
				info.screen.width,
				info.screen.height,
			],
			phone,
		);
		await run("session", "start", name, "--url", url("A"));
		await cli("tab", "rename", "A");
		await add("B");
		await cli("viewport", "set", "1920x1080");
		await add("C");
		assert.deepEqual(await first("A"), desktop);
		assert.deepEqual(await first("B"), desktop);
		assert.deepEqual(await current("B"), wide);
		assert.deepEqual(await first("C"), wide);
		await captures("B", 1920, 1080, 1);
		await cli("goto", url("phone"), "--device", "iPhone 14");
		await add("D");
		for (const tab of ["C", "D"]) {
			assert.deepEqual(await first(tab), phone);
			assert.deepEqual(await current(tab), phone);
		}
		for (const path of ["/phone", "/D"])
			assert.equal(requests.get(path), info.userAgent);
		assert.deepEqual(await current("B"), wide);
		assert.deepEqual(await current("A"), desktop);
		const state = await report("D");
		assert.deepEqual(state.differences, []);
		assert.deepEqual(state.defaults, info);
		assert.deepEqual(state.applied, info);
		await captures("D", 390, 844, 3);
		const captureFlow = join(scratch, "display.flow.json");
		const file = join(scratch, "device.png");
		await Bun.write(
			captureFlow,
			JSON.stringify({
				steps: [
					{ command: "screenshot take", input: { out: file, full: true } },
				],
			}),
		);
		await cli("--tab", "D", "flow", "run", captureFlow);
		const png = Buffer.from(await Bun.file(file).arrayBuffer());
		assert.deepEqual(
			[png.readUInt32BE(16), png.readUInt32BE(20)],
			[1170, 4800],
		);
		assert.deepEqual(await report("D"), state);
		console.log(
			`PASS: ${all.length} devices, A/B/C/D inheritance, first scripts and UA, CSS and PNG viewport/full/element at DPR 1 and 3`,
		);
		await cli("click", "button");
		const popup = (await data("tab", "list")).find(
			(t: { url: string }) => t.url === url("popup"),
		);
		assert(popup);
		assert.deepEqual(await current(popup.tabId), phone);
		console.log(
			`PASS: popup after preparation matches phone, first request mobile=${requests.get("/popup") === info.userAgent}, first script=${JSON.stringify(await first(popup.tabId))}`,
		);
		await cli("--tab", popup.tabId, "tab", "close");
		const onD = (...args: string[]) => cli("--tab", "D", ...args);
		await onD("viewport", "set", "640", "480", "2");
		await onD("goto", url("desk"));
		assert.deepEqual(await first("D"), [640, 480, 2, 0, false, 640, 480]);
		assert.doesNotMatch(requests.get("/desk") ?? "", /iPhone/);
		await captures("D", 640, 480, 2);
		await onD("viewport", "set", "640", "480", "1");
		await captures("D", 640, 480, 1);
		const script = join(scratch, "resize.js");
		await Bun.write(
			script,
			"export default async ({page})=>page.setViewportSize({width:800,height:600})",
		);
		await onD("run", script);
		const changed = await report("D");
		assert.equal(changed.actual.width, 800);
		assert.equal(changed.applied.width, 640);
		assert.equal(changed.defaults.width, 640);
		assert(changed.differences.includes("width"));
		await captures("D", 800, 600, 1);
		await add("E");
		assert.deepEqual(await first("E"), [640, 480, 1, 0, false, 640, 480]);
		for (const args of [
			["viewport", "set", "0", "600"],
			["viewport", "set", "640", "480", "0"],
			["viewport", "set", "640x480", "2"],
			["viewport", "set", "--device", "iPhone 14", "--preset", "tablet"],
			["viewport", "set", "--device", "unknown"],
			[
				"goto",
				url("invalid"),
				"--viewport",
				"123x123",
				"--device",
				"iPhone 14",
			],
		])
			assert.match(await failed(...args), /INVALID_ARGUMENTS/);
		assert(!requests.has("/invalid"));
		assert.equal((await report("E")).defaults.width, 640);
		assert.match(
			await failed("goto", "http://127.0.0.1:1/", "--preset", "tablet"),
			/Display 768x1024 .* applied.*Navigation failed/,
		);
		assert.equal((await report("E")).defaults.width, 768);
		await cli("goto", url("resized"), "--viewport", "1000x600");
		assert.deepEqual(await first("E"), [1000, 600, 1, 0, false, 1000, 600]);
		await cli("viewport", "set", "--preset", "desktop");
		await Promise.all([
			cli("--tab", "E", "viewport", "set", "--device", "iPhone 14"),
			add("parallel"),
		]);
		const initial = await first("parallel");
		assert.deepEqual(
			initial,
			requests.get("/parallel") === info.userAgent ? phone : desktop,
		);
		assert.deepEqual(await current("parallel"), initial);
		assert.deepEqual(await current("E"), phone);
		const flow = join(scratch, "display-flow.json");
		await Bun.write(
			flow,
			JSON.stringify({
				steps: [
					{
						command: "viewport set",
						input: { size: "560", height: "420", scale: "2" },
					},
					{ command: "viewport get" },
				],
			}),
		);
		await cli("flow", "run", flow);
		assert.equal((await data("viewport", "get")).actual.dpr, 2);
		await run("session", "restart", name);
		const reset = await report("D");
		assert.equal(reset.defaults.width, 1440);
		assert.equal(reset.actual.dpr, 1);
		assert.deepEqual(await current("D"), desktop);
		console.log(
			"PASS: desktop reset, independent DPR, script drift, invalid input, navigation failure, concurrent tab, Flow and restart",
		);
	} finally {
		server.stop(true);
		await run("session", "stop", name);
		await run("session", "remove", name, "--yes");
		sessions.delete(name);
	}
}
