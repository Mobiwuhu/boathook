import assert from "node:assert/strict";
import type { Harness } from "./targets.ts";

export const rawDocument = "\uFEFFFirst line\r\n中文\r\nLast line";

export function docsReadFixture() {
	const requests: Request[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			requests.push(request);
			const url = new URL(request.url);
			const text = (body: string, type = "text/plain") =>
				new Response(body, { headers: { "content-type": type } });
			const html = (body: string) => text(body, "text/html");
			switch (url.pathname) {
				case "/raw":
					return text(rawDocument);
				case "/negotiate":
					return request.headers.get("accept")?.includes("text/markdown")
						? text("# Negotiated\n", "text/markdown; charset=utf-8")
						: html("<main>HTML only</main>");
				case "/guide":
					return html(
						"<nav>Menu</nav><main><h1>Static guide</h1><p>A <b>bold</b> &amp; &#x4e2d; &eacute; &copy; example.</p></main>",
					);
				case "/guide.md":
					return text("# Markdown guide\n", "text/markdown");
				case "/html":
					return html("<main>No Markdown</main>");
				case "/bad-bytes":
					return new Response(new Uint8Array([0xff]), {
						headers: { "content-type": "text/plain" },
					});
				case "/binary":
					return text("binary", "application/octet-stream");
				case "/large":
					return new Response(
						new ReadableStream({
							start(controller) {
								for (let index = 0; index < 17; index++)
									controller.enqueue(new Uint8Array(65536).fill(65));
								controller.close();
							},
						}),
						{ headers: { "content-type": "text/plain" } },
					);
				case "/slow":
					await Bun.sleep(500);
					return text("late");
				case "/loop":
					return Response.redirect(url);
				case "/redirect":
					return new Response(null, {
						status: 307,
						headers: {
							location: "/identity",
							"set-cookie": "fixture=identity",
						},
					});
				case "/credentials":
					return new Response(null, {
						status: 302,
						headers: {
							location: url.href.replace("://", "://fixture:secret@"),
						},
					});
				case "/identity":
					return text(
						JSON.stringify(Object.fromEntries(request.headers)),
						"application/json",
					);
				case "/docs/llms.txt":
					return text("# Nearby index\n[Guide](/never-requested)\n");
				case "/llms-full.txt":
					return text("# Full documentation\n");
				case "/app":
					return html(
						'<title>Route fixture</title><main><p id="route">Route /app</p></main><iframe name="child" src="/child"></iframe><script>window.addEventListener("popstate", () => document.querySelector("#route").textContent = "Route " + location.pathname);</script>',
					);
				case "/child":
					return html(
						"<title>Child fixture</title><main><h2>Child fixture heading</h2></main>",
					);
				default:
					return new Response("missing", { status: 404 });
			}
		},
	});
	return {
		server,
		requests,
		url: (path: string) => new URL(path, server.url).href,
	};
}

type DocsReadHarness = Omit<Harness, "command"> & {
	command: (
		args: string[],
		stdin?: string | Uint8Array,
		cwd?: string,
		env?: Record<string, string>,
	) => ReturnType<Harness["command"]>;
};

export async function checkDocsRead({
	run,
	command,
	sessions,
	scratch,
}: DocsReadHarness) {
	const { server, requests, url } = docsReadFixture();
	const name = "docs-read";
	const scope = ["--session", name];
	const cli = (...args: string[]) => run(...scope, ...args);
	const data = async (...args: string[]) =>
		JSON.parse(await run("--json", ...args)).data;
	const fail = async (error: string, ...args: string[]) => {
		const response = await command(["--json", ...args]);
		assert.notEqual(response.code, 0, JSON.stringify(response));
		assert.equal(
			JSON.parse(response.out).error.code,
			error,
			JSON.stringify(response),
		);
		return response.out;
	};
	try {
		const identityResult = await command(
			["read", url("/redirect"), "--raw"],
			undefined,
			scratch,
			{
				BOATHOOK_SESSION: "unavailable-session",
				HTTP_PROXY: "http://127.0.0.1:1",
				HTTPS_PROXY: "http://127.0.0.1:1",
				NO_PROXY: "",
			},
		);
		assert.equal(identityResult.code, 0, JSON.stringify(identityResult));
		const headers = JSON.parse(identityResult.out);
		for (const header of ["cookie", "authorization", "proxy-authorization"])
			assert.equal(headers[header], undefined);
		const rawResult = await command(["read", url("/raw"), "--raw"]);
		assert.equal(rawResult.code, 0, JSON.stringify(rawResult));
		assert.equal(rawResult.out, rawDocument);
		const bounded = JSON.parse(
			await run(
				"--json",
				"--content-boundaries",
				"read",
				url("/raw?private=query"),
				"--raw",
			),
		);
		assert.equal(bounded.data.content, rawDocument);
		assert.deepEqual(bounded.content, [
			{ kind: "http", origin: server.url.origin, mediaType: "text/plain" },
		]);
		assert.match(
			await run("--content-boundaries", "read", url("/guide")),
			/^> # Static guide/m,
		);
		await fail("INVALID_ARGUMENTS", "--max-output", "3", "read", url("/raw"));
		const conflict = await command([
			"--content-boundaries",
			"read",
			url("/raw"),
			"--raw",
		]);
		assert.equal(conflict.code, 2);
		assert.match(conflict.err, /--json/);
		await fail(
			"INVALID_ARGUMENTS",
			"--input-hold",
			crypto.randomUUID(),
			"read",
			url("/guide"),
		);
		assert.equal(
			(await data("read", url("/raw"), "--raw")).content,
			rawDocument,
		);
		assert.equal(
			(await data("read", url("/guide"))).content,
			"# Static guide\n\nA bold & 中 é © example.",
		);
		assert.equal(
			(await data("read", url("/negotiate"), "--require-md")).content,
			"# Negotiated\n",
		);
		const md = await data("read", url("/guide"), "--require-md");
		assert.equal(md.url, url("/guide.md"));
		assert.equal(md.content, "# Markdown guide\n");
		await fail("READ_MARKDOWN_REQUIRED", "read", url("/html"), "--require-md");
		await fail("READ_UNSUPPORTED_RESPONSE", "read", url("/binary"), "--raw");
		await fail("READ_UNSUPPORTED_RESPONSE", "read", url("/bad-bytes"), "--raw");
		await fail("READ_BODY_TOO_LARGE", "read", url("/large"));
		await fail("READ_TIMEOUT", "--timeout", "50", "read", url("/slow"));
		await fail("READ_TOO_MANY_REDIRECTS", "read", url("/loop"));
		assert.doesNotMatch(
			await fail("READ_URL_INVALID", "read", url("/credentials")),
			/secret/,
		);
		await fail("INVALID_ARGUMENTS", "read", "--raw");
		await fail("INVALID_ARGUMENTS", ...scope, "read", url("/guide"));
		await fail("INVALID_ARGUMENTS", "read", url("/guide"), "--outline");
		assert.equal(
			(await data("read", url("/docs/project/start"), "--llms", "index")).url,
			url("/docs/llms.txt"),
		);
		assert.equal(
			(await data("read", url("/docs/project/start"), "--llms", "full"))
				.content,
			"# Full documentation\n",
		);
		await fail(
			"READ_INDEX_NOT_FOUND",
			"read",
			url("/unknown/page"),
			"--llms",
			"index",
		);
		assert(
			!requests.some(
				(request) => new URL(request.url).pathname === "/never-requested",
			),
		);
		console.log(
			"PASS: HTTP read verified raw bytes, Markdown, HTML, request isolation and bounds, both indexes and missing index",
		);

		sessions.add(name);
		await run("session", "start", name, "--url", url("/app"));
		await cli("frame", "switch", "--selector", "iframe");
		assert.match(await cli("read"), /Child fixture heading/);
		const independent = await command(
			["--json", "read", url("/guide"), "--require-md"],
			undefined,
			scratch,
			{ BOATHOOK_SESSION: name },
		);
		assert.equal(independent.code, 0, JSON.stringify(independent));
		assert.equal(JSON.parse(independent.out).data.url, url("/guide.md"));
		assert.equal(await cli("url"), url("/app"));
		assert.match(await cli("read"), /Child fixture heading/);
		const before = requests.length;
		const move = await data(...scope, "pushstate", "/route-two");
		assert.equal(move.url, url("/route-two"));
		assert.equal(move.previousUrl, url("/app"));
		assert.equal(move.historyLength, move.previousHistoryLength + 1);
		assert.match(await cli("read"), /Child fixture heading/);
		await cli("frame", "main");
		assert.match(await cli("read"), /Route \/route-two/);
		assert.equal(await cli("url"), url("/route-two"));
		await fail(
			"PUSHSTATE_INVALID_URL",
			...scope,
			"pushstate",
			"http://127.0.0.1:1/blocked",
		);
		assert.equal(await cli("url"), url("/route-two"));
		await cli("back");
		await cli("wait", "--text", "Route /app");
		assert.equal(await cli("url"), url("/app"));
		await cli("forward");
		await cli("wait", "--text", "Route /route-two");
		assert.equal(await cli("url"), url("/route-two"));
		assert(
			!requests
				.slice(before)
				.some((request) =>
					["/app", "/route-two"].includes(new URL(request.url).pathname),
				),
		);
		console.log(
			"PASS: Chrome verified selected-Frame read, route content, URL, history, back/forward and cross-origin rejection",
		);
	} finally {
		await server.stop(true);
	}
}
