import assert from "node:assert/strict";
import { join } from "node:path";
import type { Harness } from "./targets.ts";

export async function checkWait({ run, command, sessions, scratch }: Harness) {
	const name = "wait-fixture";
	sessions.add(name);
	const image = Promise.withResolvers<void>();
	const fixture = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 60,
		async fetch(request) {
			const { pathname } = new URL(request.url);
			if (pathname === "/image") {
				await image.promise;
				return new Response(null, { status: 204 });
			}
			const html =
				pathname === "/opaque"
					? "<title>Opaque frame</title><p>Opaque text</p><script>window.embeddedReady=true</script>"
					: pathname === "/child"
						? '<title>Child</title><p id="child">Child text</p><img src="/image">'
						: '<title>Parent</title><p id="ready">Parent text</p><visible>Selector word</visible><div id="hidden" hidden>Secret text</div><iframe id="child-frame" name="child" src="/child"></iframe>';
			return new Response(html, { headers: { "content-type": "text/html" } });
		},
	});
	const url = new URL("/start?literal=*", fixture.url).href;
	const child = new URL("/child", fixture.url).href;
	const scope = ["--session", name];
	const cli = (...args: string[]) =>
		run(...scope, "--timeout", "3000", ...args);
	const data = async (...args: string[]) =>
		JSON.parse(await run("--json", ...scope, "--timeout", "3000", ...args))
			.data;
	const failure = async (code: string, ...args: string[]) => {
		const result = await command([
			"--json",
			...scope,
			"--timeout",
			"650",
			"wait",
			...args,
		]);
		assert.notEqual(result.code, 0, JSON.stringify({ args, ...result }));
		assert.equal(
			JSON.parse(result.out).error.code,
			code,
			JSON.stringify({ args, ...result }),
		);
	};
	try {
		await run("session", "start", name, "--url", url);
		assert.deepEqual(await data("wait", "#ready"), {
			waited: "selector",
			selector: "#ready",
			state: "visible",
		});
		await cli("wait", "visible");
		await cli("wait", "#hidden", "--state", "hidden");
		await cli("wait", "#hidden", "--state", "attached");
		await cli("wait", "#missing", "--state", "detached");
		await failure("WAIT_TIMEOUT", "#hidden", "--state", "detached");
		await failure("WAIT_TIMEOUT", "#hidden");
		await cli(
			"eval",
			"setTimeout(() => document.querySelector('#hidden').remove(), 350)",
		);
		await cli("wait", "#hidden", "--state", "detached");
		await cli("wait", "--text", "Parent text");
		await cli("wait", "--url", "**/start?literal=*");
		await cli("wait", "--url", "/start?literal=", "--url-match", "substring");
		await cli("wait", "--url", "?literal=*", "--url-match", "substring");
		await cli("wait", "--url", "/start[?]literal=[*]$", "--url-match", "regex");
		await failure("WAIT_TIMEOUT", "--url", "*/start", "--url-match", "glob");
		await failure("WAIT_TIMEOUT", "--url", "/START");
		const delayStarted = performance.now();
		assert.deepEqual(await data("wait", "75"), { waited: "timeout", ms: 75 });
		assert.ok(performance.now() - delayStarted >= 75);
		await cli("wait", "--fn", "document.title === 'Parent'");
		await cli(
			"eval",
			"setTimeout(() => document.body.dataset.delayedFlag = 'yes', 350)",
		);
		await cli("wait", "--fn", "document.body.dataset.delayedFlag === 'yes'");
		await failure("WAIT_EXPRESSION_ERROR", "--fn", "(");
		await failure("WAIT_EXPRESSION_ERROR", "--fn", "missingFunction()");
		for (const expression of [
			"Promise.resolve(false)",
			"Promise.reject(new Error('rejected'))",
			"new Promise(() => {})",
		])
			await failure("WAIT_EXPRESSION_ERROR", "--fn", expression);
		await failure("WAIT_TIMEOUT", "--fn", "false");
		await cli("frame", "switch", "child");
		await cli("wait", "#child");
		await cli("wait", "#ready", "--state", "hidden");
		await cli("wait", "--text", "Child text");
		assert.deepEqual(await data("wait", "--url", "**/child"), { url: child });
		await cli("wait", "--fn", "document.title === 'Child'");
		await failure("WAIT_TIMEOUT", "--fn", "document.title === 'Parent'");
		await cli("wait", "--load", "domcontentloaded");
		await failure("WAIT_TIMEOUT", "--load", "load");
		await failure("WAIT_TIMEOUT", "--load", "networkidle");
		image.resolve();
		for (const state of ["load", "networkidle"])
			assert.deepEqual(await data("wait", "--load", state), { state });
		await cli(
			"page-eval",
			"page.frame({name:'child'}).evaluate(() => window.appReady = true, undefined, false)",
		);
		await cli(
			"wait",
			"--fn",
			"document.title === 'Child' && window.appReady === true",
		);
		const flow = join(scratch, "wait.flow.json");
		await Bun.write(
			flow,
			JSON.stringify({
				steps: [
					{ command: "wait", input: { target: "#child", state: "attached" } },
					{ command: "wait", input: { load: "load" } },
					{ command: "wait", input: { text: "Child text" } },
					{ command: "wait", input: { url: "/child$", urlMatch: "regex" } },
					{
						command: "wait",
						input: {
							fn: "document.title === 'Child' && window.appReady === true",
						},
					},
					{ command: "wait", input: { target: "25" } },
				],
			}),
		);
		assert.equal((await data("flow", "run", flow)).summary.passed, 6);
		await cli("frame", "main");
		await cli(
			"eval",
			"document.body.insertAdjacentHTML('beforeend', '<iframe id=opaque sandbox=allow-scripts src=/opaque></iframe>')",
		);
		await cli("frame", "switch", "--selector", "#opaque");
		await cli(
			"wait",
			"--fn",
			"document.title === 'Opaque frame' && window.embeddedReady === true",
		);
		await cli("frame", "main");
		await cli("frame", "switch", "child");
		await failure("INVALID_ARGUMENTS", "--state", "gone", "#child");
		await failure("INVALID_ARGUMENTS", "--state", "attached", "10");
		await failure("INVALID_ARGUMENTS", "#child", "--text", "Child text");
		await failure("INVALID_ARGUMENTS", "--load", "load", "--fn", "true");
		await failure("INVALID_ARGUMENTS", "--url", "child", "--url", "parent");
		await failure("INVALID_ARGUMENTS", "--url-match", "regex", "--fn", "true");
		await failure("INVALID_ARGUMENTS", "--fn");
		await failure(
			"INVALID_ARGUMENTS",
			"--state",
			"attached",
			"--state",
			"visible",
			"#child",
		);
		await failure("INVALID_ARGUMENTS", "--download", "--text", "other");
		await failure("INVALID_ARGUMENTS", "visible", "#child");
		const help = await run("help", "wait");
		for (const flag of [
			"--state",
			"--text",
			"--url",
			"--url-match",
			"--load",
			"--fn",
		])
			assert.ok(help.includes(flag), help);
		const item = JSON.parse(await run("--json", "help", "wait")).data
			.commands[0];
		assert.equal(item.name, "wait");
		assert.deepEqual(Object.keys(item.schema.args.properties), ["target"]);
		assert.equal(item.actions, undefined);
		console.log(
			"PASS: wait modes, scopes, deadlines, Flow, named inputs and discovery",
		);
	} finally {
		image.resolve();
		fixture.stop(true);
		await run("session", "stop", name);
		await run("session", "remove", name, "--yes");
		sessions.delete(name);
	}
}
