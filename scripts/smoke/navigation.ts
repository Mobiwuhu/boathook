import assert from "node:assert/strict";
import type { Harness } from "./targets.ts";

export async function checkNavigation({ run, command, sessions }: Harness) {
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
			if (url.pathname === "/long")
				return html(`<main>${"长".repeat(55_000)}</main>`);
			return html(
				"<title>Guide</title><nav>Site menu</nav><main>Guide</main><iframe name='child' src='/child'></iframe>",
			);
		},
	});
	const url = (path: string) => new URL(path, server.url).href;
	try {
		await run("session", "start", name, "--url", url("/"));
		assert.equal(await cli("title"), "Guide");
		for (const alias of ["open", "navigate"]) {
			const offline = await command(["--json", alias, url("/")]);
			assert.equal(offline.code, 2);
			assert.equal(JSON.parse(offline.out).error.code, "COMMAND_NOT_FOUND");
			assert.equal((await fail(alias, url("/"))).code, "COMMAND_NOT_FOUND");
		}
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
		// Chrome can commit its error document after goto reports the failure.
		await cli("wait", "--url", "chrome-error://*");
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

		assert.match(await cli("text"), /Site menu/);
		await cli("frame", "switch", "child");
		assert.match(await cli("text"), /Child paragraph/);
		assert.deepEqual(await data("title"), { title: "Guide" });
		assert.deepEqual(await data("url"), { url: url("/") });
		await cli("frame", "main");
		await cli("goto", url("/long"));
		const prefix = "长".repeat(50_000);
		assert.equal(await cli("text"), prefix);
		assert.deepEqual(await data("text"), { text: prefix, truncated: true });
		assert.deepEqual(await data("text", "main"), {
			text: prefix,
			truncated: true,
		});
		assert.deepEqual(await data("html", "main", "--inner"), {
			html: prefix,
			truncated: true,
		});
		assert.deepEqual(await data("html", "main"), {
			html: `<main>${prefix}`.slice(0, 50_000),
			truncated: true,
		});
		assert.match(
			await cli("html", "main", "--inner"),
			/truncated at 50000 chars/,
		);
		await cli(
			"eval",
			"document.querySelector('main').textContent = '长'.repeat(49999) + '🙂tail'; void 0",
		);
		const safePrefix = prefix.slice(0, -1);
		for (const args of [
			["text"],
			["text", "main"],
			["find", "role", "main", "text"],
		]) {
			assert.deepEqual(await data(...args), {
				text: safePrefix,
				truncated: true,
			});
		}
		assert.deepEqual(await data("html", "main", "--inner"), {
			html: safePrefix,
			truncated: true,
		});
		await cli("back");
		assert.equal(await cli("url"), url("/"));
		await cli("forward");
		assert.equal(await cli("url"), url("/long"));
		console.log(
			"PASS: selected frame text, document length limit and back/forward",
		);

		const stdin = async (source: string | Uint8Array) =>
			command(["--json", "--session", name, "eval", "--stdin"], source);
		const source = [
			"const value = '你好🙂';",
			"// literal option: --stdin",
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
		assert.equal(
			(await fail("eval", "--stdin", "document.title")).code,
			"INVALID_ARGUMENTS",
		);
		assert.equal((await data("goto", url("/start"))).status, 404);
		assert.deepEqual(await data("text"), {
			text: "HTTP error document",
			truncated: false,
		});
		assert.equal((await data("eval", "document.title")).text, "Missing");
		console.log("PASS: CLI navigation, text, eval and stdin conflicts");
	} finally {
		await command(["session", "stop", name]);
		server.stop(true);
	}
}
