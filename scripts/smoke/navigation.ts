import assert from "node:assert/strict";
import { join } from "node:path";
import type { Harness } from "./targets.ts";

export async function checkNavigation({
	run,
	command,
	sessions,
	scratch,
}: Harness) {
	const name = "navigation";
	sessions.add(name);
	const scope = ["--session", name];
	const cli = (...args: string[]) => run(...scope, ...args);
	const data = async (...args: string[]) =>
		JSON.parse(await run("--json", ...scope, ...args)).data;
	const fail = async (...args: string[]) => {
		const receipt = await command(["--json", ...scope, ...args]);
		assert.notEqual(receipt.code, 0, JSON.stringify(receipt));
		return JSON.parse(receipt.out).error;
	};
	let appVisits = 0;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			const url = new URL(request.url);
			if (url.pathname === "/start")
				return Response.redirect(new URL("/hop", url), 307);
			if (url.pathname === "/hop")
				return Response.redirect(new URL("/missing", url), 302);
			const html = (body: string, status = 200) =>
				new Response(body, {
					status,
					headers: { "content-type": "text/html;charset=utf-8" },
				});
			if (url.pathname === "/missing")
				return html(
					"<title>Missing</title><main>HTTP error document</main>",
					404,
				);
			if (url.pathname === "/child")
				return html(
					"<title>Child</title><main><h2>Frame content</h2><p>Child paragraph</p></main>",
				);
			if (url.pathname === "/app" || url.pathname === "/route-two") {
				appVisits++;
				return html(
					`<main><p id="route">Route /app</p></main><iframe name="child" src="/child"></iframe><script>addEventListener('popstate',()=>document.getElementById('route').textContent='Route '+location.pathname)</script>`,
				);
			}
			if (url.pathname === "/empty")
				return html("<title>Empty</title><main></main>");
			if (url.pathname === "/long")
				return html(
					`<main><h1>Long article</h1><p>${"长".repeat(55_000)}</p></main>`,
				);
			return html(
				"<title>Guide</title><header>Top banner</header><nav>Site menu</nav>" +
					"<main><article><header><h1>Setup guide</h1></header>" +
					"<p>Introduction to the guide.</p><h3>Tools</h3>" +
					"<p>INSTALL the core package [beta].</p><h4>Validation</h4>" +
					"<p>Install the fixture plugin.</p><p>Keep this unrelated line out of filtered results.</p>" +
					"<p hidden>Hidden paragraph</p><p aria-hidden='true'>Excluded accessibility text</p>" +
					"<p style='display:none'>Hidden by style</p><aside>Sidebar message</aside>" +
					"<details><summary>Details</summary><p>Closed detail</p></details>" +
					"</article></main><footer>Site footer</footer><iframe name='child' src='/child'></iframe>",
			);
		},
	});
	const url = (path: string) => new URL(path, server.url).href;
	try {
		await run("session", "start", name, "--url", url("/"));
		assert.equal(await cli("title"), "Guide");
		for (const alias of ["open", "navigate"])
			assert.equal((await fail(alias, url("/"))).code, "INVALID_ARGUMENTS");
		const redirect = await data("goto", url("/start"));
		assert.deepEqual(redirect, {
			url: url("/missing"),
			title: "Missing",
			status: 404,
			redirects: [
				{ url: url("/start"), status: 307 },
				{ url: url("/hop"), status: 302 },
			],
		});
		assert.match(await cli("goto", url("/missing")), /HTTP 404/);
		assert.equal(
			(await fail("goto", "http://127.0.0.1:1/")).code,
			"NAVIGATION_FAILED",
		);
		assert.equal((await data("goto", "about:blank")).status, null);
		assert.deepEqual(await data("goto", url("/")), {
			url: url("/"),
			title: "Guide",
			status: 200,
			redirects: [],
		});
		console.log(
			"PASS: startup URL, final URL/title/status, complete HTTP redirect chain, and transport failure",
		);

		const body = await data("read");
		assert.equal(body.title, "Guide");
		assert.equal(body.url, url("/"));
		assert.equal(body.truncated, false);
		assert.match(body.content, /Introduction to the guide/);
		assert.doesNotMatch(
			body.content,
			/Top banner|Site menu|Sidebar message|Site footer|Hidden paragraph|Hidden by style|Excluded accessibility text|Closed detail|Child paragraph/,
		);
		assert.match(await cli("text"), /Site menu/);
		assert.equal(
			await cli("read", "--outline"),
			["# Setup guide", "### Tools", "#### Validation"].join(
				String.fromCharCode(10),
			),
		);
		const filtered = (await data("read", "--filter", "install")).content;
		assert.match(filtered, /INSTALL the core package/);
		assert.match(filtered, /Install the fixture plugin/);
		assert.doesNotMatch(filtered, /Introduction|unrelated line/);
		assert.match(await cli("read", "--filter", "[beta]"), /core package/);
		assert.equal(
			await cli("read", "--outline", "--filter", "plugin"),
			["# Setup guide", "### Tools", "#### Validation"].join(
				String.fromCharCode(10),
			),
		);
		assert.equal((await data("read", "--filter", "no match")).content, "");
		assert.equal((await fail("read", url("/"))).code, "INVALID_ARGUMENTS");
		await cli("frame", "switch", "child");
		assert.equal(await cli("read", "--outline"), "## Frame content");
		assert.equal((await data("read")).url, url("/child"));
		await cli("frame", "main");
		await cli("goto", url("/app"));
		await cli("frame", "switch", "child");
		const move = await data("pushstate", "/route-two");
		assert.equal(move.url, url("/route-two"));
		assert.equal(move.previousUrl, url("/app"));
		assert.equal(move.historyLength, move.previousHistoryLength + 1);
		assert.match(await cli("read"), /Child paragraph/);
		await cli("frame", "main");
		assert.match(await cli("read"), /Route \/route-two/);
		assert.equal(
			(await fail("pushstate", "http://127.0.0.1:1/blocked")).code,
			"PUSHSTATE_INVALID_URL",
		);
		assert.equal(await cli("url"), url("/route-two"));
		for (const [action, path] of [
			["back", "/app"],
			["forward", "/route-two"],
		]) {
			await cli(action);
			await cli("wait", "--text", `Route ${path}`);
			assert.equal(await cli("url"), url(path));
		}
		assert.equal(appVisits, 1);
		console.log(
			"PASS: same-origin history, route content, frame selection and back/forward without reload",
		);
		await cli("goto", url("/empty"));
		assert.equal((await data("read", "--outline")).content, "");
		await cli("goto", url("/long"));
		const long = await data("read");
		assert.equal(long.truncated, true);
		assert.equal(long.content.length, long.limit);
		assert.match(await cli("read"), /Content shortened/);
		console.log(
			"PASS: rendered document, child frame, noise exclusion, heading levels, literal filter, and bounded output",
		);

		const stdin = async (source: string | Uint8Array) =>
			command(["--json", "--session", name, "eval", "--stdin"], source);
		const source = [
			"const value = '你好🙂';",
			"// literal option words: --base64 and --stdin",
			"value.length + value",
		].join(String.fromCharCode(10));
		const receipt = await stdin(source);
		assert.equal(receipt.code, 0, JSON.stringify(receipt));
		assert.equal(JSON.parse(receipt.out).data.text, "4你好🙂");
		for (const test of [
			"",
			" ",
			" ".repeat(129 * 1024),
			new Uint8Array([0xff]),
		]) {
			const failed = await stdin(test);
			assert.equal(failed.code, 2, JSON.stringify(failed));
			assert.equal(JSON.parse(failed.out).error.code, "INVALID_ARGUMENTS");
		}
		const invalid = await stdin("const =s;");
		assert.notEqual(invalid.code, 0, JSON.stringify(invalid));
		console.log(
			"PASS 235: compiled CLI reads multiline UTF-8 stdin, preserves script contents, and reports blank, oversized, bad encoding and JavaScript errors",
		);
		const encoded = Buffer.from(
			["const value = '你好🙂';", "value + '!'"].join(String.fromCharCode(10)),
		).toString("base64");
		assert.equal(await cli("eval", "--base64", encoded), "你好🙂!");
		assert.equal(
			(await fail("eval", "--base64", "%%%")).code,
			"INVALID_ARGUMENTS",
		);
		assert.equal(
			(await fail("eval", "--base64", "/w==")).code,
			"INVALID_ARGUMENTS",
		);
		assert.equal(
			(await fail("eval", "--stdin", "--base64", encoded)).code,
			"INVALID_ARGUMENTS",
		);
		assert.equal(
			(await fail("eval", "--stdin", "document.title")).code,
			"INVALID_ARGUMENTS",
		);
		assert.equal(
			(await fail("eval", "--base64", encoded, "document.title")).code,
			"INVALID_ARGUMENTS",
		);
		assert.equal((await fail("eval", "--base64")).code, "INVALID_ARGUMENTS");
		const file = join(scratch, "navigation.json");
		await Bun.write(
			file,
			JSON.stringify({
				steps: [
					{ command: "goto", input: { url: url("/start") } },
					{ command: "read", input: { filter: "error" } },
					{ command: "eval", input: { expression: "document.title" } },
					{ command: "eval", input: { base64: encoded } },
				],
			}),
		);
		const flow = await data("flow", "run", file);
		assert.equal(flow.steps[0].response.data.status, 404);
		assert.equal(flow.steps[1].response.data.content, "HTTP error document");
		assert.equal(flow.steps[2].response.data, "Missing");
		assert.equal(flow.steps[3].response.data, "你好🙂!");
		await Bun.write(
			file,
			JSON.stringify({ steps: [{ command: "eval", input: { stdin: true } }] }),
		);
		const flowFailure = await command([
			"--json",
			...scope,
			"flow",
			"run",
			file,
		]);
		assert.notEqual(flowFailure.code, 0);
		assert.match(flowFailure.out, /only available in the CLI/);
		console.log(
			"PASS: Base64 UTF-8 and input conflicts, CLI and Flow navigation, reading and evaluation",
		);
	} finally {
		await command(["session", "stop", name]);
		server.stop(true);
	}
}
