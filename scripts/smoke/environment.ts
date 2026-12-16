import assert from "node:assert/strict";
import { join } from "node:path";
import type { Harness } from "./targets.ts";

export async function checkEnvironment({
	run,
	command,
	sessions,
	scratch,
}: Harness) {
	const name = "environment";
	sessions.add(name);
	const scope = ["--session", name];
	const cli = (...args: string[]) => run(...scope, ...args);
	const data = async (...args: string[]) =>
		JSON.parse(await run("--json", ...scope, ...args)).data;
	const failure = async (...args: string[]) => {
		const result = await command([...scope, ...args]);
		assert.notEqual(result.code, 0, JSON.stringify({ args, ...result }));
		return result.err + result.out;
	};
	const received = new Map<string, number>();
	let slowRequests = 0;
	let sampleStatus = 200;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const { pathname } = new URL(request.url);
			received.set(pathname, (received.get(pathname) ?? 0) + 1);
			if (pathname === "/slow") {
				slowRequests++;
				await Bun.sleep(5500);
			}
			return new Response(
				`<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>Environment</title><body style="margin:0">${pathname}</body>`,
				{
					status: pathname === "/sample" ? sampleStatus : 200,
					headers: { "Content-Type": "text/html", "Cache-Control": "no-store" },
				},
			);
		},
	});
	const url = (path: string) => new URL(path, server.url).href;
	try {
		await run("session", "start", name, "--url", url("/original"));
		await cli("tab", "rename", "A");
		await cli("viewport", "set", "1920x1080");
		const saved = join(scratch, "saved-state.json");
		await cli("eval", "localStorage.setItem('probe','ok')");
		await cli("auth-state", "save", saved);
		await cli(
			"eval",
			"localStorage.clear(); localStorage.setItem('unrelated','kept')",
		);
		const previous = received.get("/");
		await cli("auth-state", "load", saved);
		assert.equal(await cli("url"), url("/original"));
		assert.equal(received.get("/"), previous);
		assert.equal(
			await cli("eval", "localStorage.probe + '/' + localStorage.unrelated"),
			"ok/kept",
		);
		await cli("eval", "document.title = 'Kept'");
		const unchanged = async () => {
			assert.equal(await cli("title"), "Kept");
			assert.equal(
				await cli("eval", "innerWidth+'x'+innerHeight"),
				"1920x1080",
			);
			assert.equal(
				await cli("page-eval", "page.context().pages().length"),
				"1",
			);
			assert.equal((await data("tab", "list")).length, 1);
		};
		await cli("vrt", "init");
		await cli("vrt", "baseline", "--url", url("/sample"));
		assert.equal(
			(await data("vrt", "check", "--url", url("/sample"))).passCount,
			2,
		);
		await unchanged();
		sampleStatus = 404;
		for (const action of ["check", "baseline"])
			assert.match(
				await failure("vrt", action, "--url", url("/sample")),
				/HTTP 404/,
			);
		assert.match(
			await failure("diff", "url", url("/sample"), url("/sample")),
			/HTTP 404/,
		);
		sampleStatus = 200;
		await failure("vrt", "check", "--url", url("/unrelated"));
		await unchanged();
		await failure(
			"--timeout",
			"4500",
			"vrt",
			"baseline",
			"--url",
			url("/slow"),
		);
		assert.equal(slowRequests, 1);
		await unchanged();
		const out = join(scratch, "responsive");
		const { breakpoints } = await data(
			"responsive",
			"--breakpoints",
			"375x667,800x600",
			"--out",
			out,
		);
		assert.equal(breakpoints.length, 2);
		for (const bp of breakpoints)
			assert.equal(
				Buffer.from(await Bun.file(bp.path).arrayBuffer()).readUInt32BE(16),
				bp.width,
			);
		await unchanged();
		console.log(
			"PASS: VRT success, mismatch, timeout and responsive captures preserve the document and release scratch pages",
		);

		const fetchTime = async (tab: string, path: string) => {
			const before = received.get(path) ?? 0;
			const ms = await data(
				"--tab",
				tab,
				"eval",
				`(async()=>{const start=performance.now(); try{await (await fetch('${path}',{cache:'no-store'})).text();return performance.now()-start;}catch{return -1}})()`,
			);
			assert.equal(
				(received.get(path) ?? 0) - before,
				ms < 0 ? 0 : 1,
				`${path}: ${ms}`,
			);
			return ms as number;
		};
		const sample = async (tab: string) => {
			const values = [];
			for (let i = 0; i < 3; i++) values.push(await fetchTime(tab, "/measure"));
			assert(values.every((n) => n >= 0));
			return Math.round(values.sort((a, b) => a - b)[1] as number);
		};
		await cli("tab", "new", url("/second"), "--name", "B");
		const baseline = await sample("A");
		await cli("--tab", "A", "throttle", "--latency", "450");
		const slow = await sample("A");
		assert(slow >= 400, `slow ${slow}`);
		assert((await fetchTime("A", "/before")) >= 0);
		await cli("offline", "on");
		assert.equal(await fetchTime("A", "/during"), -1);
		assert.equal(await fetchTime("B", "/during"), -1);
		assert.equal(await cli("eval", "navigator.onLine"), "false");
		assert.match(
			await failure("tab", "new", url("/offline-navigation"), "--name", "C"),
			/ERR_INTERNET_DISCONNECTED/,
		);
		// Chrome may reload its own network error document as soon as it
		// comes back online. Leave it while still offline, and count it apart
		// from application fetches so neither can mask the other.
		await cli("--tab", "C", "goto", "about:blank");
		assert.equal(received.get("/offline-navigation") ?? 0, 0);
		assert.equal(received.get("/during") ?? 0, 0);
		await cli("offline", "off");
		assert((await fetchTime("A", "/after")) >= 0);
		await cli("--tab", "C", "goto", url("/recovered"));
		const recovered = await sample("A");
		const other = await sample("B");
		assert.equal(
			(await data("--tab", "A", "throttle", "status")).throttle.latency,
			450,
		);
		assert.equal(
			(await data("--tab", "B", "throttle", "status")).throttle,
			null,
		);
		await cli("--tab", "A", "throttle", "off");
		const cleared = await sample("A");
		assert(
			recovered >= 400 && Math.max(other, cleared, baseline) < recovered / 2,
			JSON.stringify({ baseline, slow, recovered, other, cleared }),
		);
		for (const preset of ["slow-3g", "3g", "4g", "wifi", "cable"]) {
			assert.equal((await data("throttle", preset)).throttle.preset, preset);
		}
		await cli("offline", "on");
		await cli("throttle", "off");
		assert.equal(await fetchTime("C", "/during"), -1);
		await cli("offline", "off");
		assert.deepEqual(
			["/before", "/during", "/after"].map((key) => received.get(key) ?? 0),
			[1, 0, 1],
		);
		for (const args of [
			["offline"],
			["offline", "on", "off"],
			["throttle", "--latency", "20ms"],
			["throttle", "3g", "--latency", "40"],
			["throttle", "--download", "5", "--download", "6"],
		])
			await failure(...args);
		const flow = join(scratch, "network.json");
		await Bun.write(
			flow,
			JSON.stringify({
				steps: [
					{ command: "offline on" },
					{
						command: "throttle",
						input: { download: "200", upload: "50", latency: "800" },
					},
					{ command: "offline off" },
					{ command: "throttle", input: { preset: "status" } },
				],
			}),
		);
		const { steps } = await data("flow", "run", flow);
		assert.equal(steps[1].response.data.offline, true);
		assert.deepEqual(steps[3].response.data, {
			offline: false,
			throttle: { download: 204800, upload: 51200, latency: 800 },
		});
		const custom = await sample("C");
		assert(custom >= 750, `custom ${custom}`);
		await cli("throttle", "off");
		console.log(
			`PASS: offline requests 1/0/1, tab throttle medians in ms ${JSON.stringify({ baseline, slow, recovered, other, cleared, custom })}`,
		);
	} finally {
		server.stop(true);
		await run("session", "stop", name);
		await run("session", "remove", name, "--yes");
		sessions.delete(name);
	}
}
