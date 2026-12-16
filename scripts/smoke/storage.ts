import assert from "node:assert/strict";
import { join } from "node:path";
import type { Harness } from "./targets.ts";

export async function checkStorage({
	run,
	command,
	sessions,
	scratch,
}: Harness) {
	const name = "storage-parity";
	sessions.add(name);
	const scope = ["--session", name];
	const cli = (...args: string[]) => run(...scope, ...args);
	const data = async (...args: string[]) =>
		JSON.parse(await run("--json", ...scope, ...args)).data;
	const fail = async (...args: string[]) => {
		const result = await command(["--json", ...scope, ...args]);
		assert.notEqual(result.code, 0, JSON.stringify({ args, ...result }));
		return result.out + result.err;
	};
	const fixture = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			const { pathname } = new URL(request.url);
			if (pathname.endsWith("/echo"))
				return new Response(request.headers.get("cookie") ?? "");
			if (pathname === "/missing")
				return new Response("missing", { status: 404 });
			if (pathname !== "/") return new Response(null, { status: 204 });
			return new Response(
				'<title>Storage fixture</title><button id="record" onclick="console.warn(location.hostname + &quot; warn&quot;); console.info(&quot;fixture info&quot;); fetch(&quot;/missing&quot;)">Record</button><iframe name="fixture-frame" srcdoc="<p>Fixture frame</p>"></iframe>',
				{ headers: { "content-type": "text/html" } },
			);
		},
	});
	const origin = fixture.url.origin;
	const other = `http://localhost:${fixture.port}`;
	const main = ["--tab", "main"];
	const neighbour = ["--tab", "neighbour"];
	const outside = ["--tab", "outside"];
	const cookieScope = ["--url", origin];
	const webScope = ["--origin", origin];
	const secret = "fixture-value-73";
	const localMarker = "fixture-local-28";
	const sessionMarker = "fixture-session-82";
	const consoleFor = async (tab: string[], ...flags: string[]) =>
		(await data(...tab, "console", ...flags)) as Array<{ text: string }>;
	const hasWarning = (rows: Array<{ text: string }>, host: string) =>
		rows.some(({ text }) => text.includes(`${host} warn`));
	const echo = (tab: string[], path: string) =>
		cli(
			...tab,
			"eval",
			`fetch(${JSON.stringify(path)}).then(response => response.text())`,
		);
	try {
		await run("session", "start", name, "--url", fixture.url.href);
		await cli("tab", "rename", "main");
		await cli("tab", "new", fixture.url.href, "--name", "neighbour");
		await cli("tab", "new", other, "--name", "outside");
		await cli(...main, "click", "#record");
		await cli(...outside, "click", "#record");
		assert(
			hasWarning(await consoleFor(main, "--level", "warning"), "127.0.0.1"),
		);
		assert(
			hasWarning(await consoleFor(main, "--level", "warning"), "127.0.0.1"),
		);
		assert(hasWarning(await consoleFor(outside), "localhost"));
		assert(!hasWarning(await consoleFor(neighbour), "127.0.0.1"));
		assert.match(
			await fail(...main, "console", "--level", "warning", "--clear"),
			/Choose --level or --clear/,
		);
		const requests = (...tab: string[]) =>
			data(
				...tab,
				"network",
				"requests",
				"--status",
				"404",
				"--filter",
				"/missing",
			);
		assert.equal((await requests(...main)).length, 1);
		assert.equal((await requests(...main)).length, 1);

		const expiry = Math.floor(Date.now() / 1000) + 3600;
		const cookie = await data(
			...main,
			"cookies",
			"set",
			"fixture",
			secret,
			...cookieScope,
			"--path",
			"/scoped",
			"--http-only",
			"--same-site",
			"Lax",
			"--expires",
			String(expiry),
		);
		assert.equal(cookie.domain, "127.0.0.1");
		assert.equal(cookie.path, "/scoped");
		assert.equal(cookie.expires, expiry);
		assert.equal(cookie.httpOnly, true);
		assert.equal(cookie.sameSite, "Lax");
		assert(!JSON.stringify(cookie).includes(secret));
		await cli(...main, "cookies", "set", "fixture", "root", ...cookieScope);
		await cli(
			...outside,
			"cookies",
			"set",
			"outside",
			"separate",
			"--url",
			other,
		);
		assert.match(
			await echo(main, "/scoped/echo"),
			new RegExp(`fixture=${secret}`),
		);
		assert.equal(await echo(main, "/echo"), "fixture=root");
		assert.equal(await echo(outside, "/echo"), "outside=separate");
		assert.equal(await cli(...main, "eval", "document.cookie"), "fixture=root");
		const list = await data("cookies", "get", "--domain", "127.0.0.1");
		assert.equal(list.length, 2);
		assert(list.every((entry: object) => !("value" in entry)));
		assert(!JSON.stringify(list).includes(secret));
		assert(!(await cli("cookies", "get")).includes(secret));
		assert.match(
			await fail(...main, "cookies", "set", "fixture", secret),
			/url/i,
		);
		assert(
			!(
				await fail(...main, "cookies", "set", "fixture", secret, "--url", other)
			).includes(secret),
		);
		assert.match(
			await fail(
				...main,
				"cookies",
				"set",
				"fixture",
				"invalid;fixture",
				...cookieScope,
			),
			/Invalid cookie value/,
		);
		assert.match(
			await fail(...main, "cookies", "clear", "--url", other),
			/must match/,
		);

		assert(
			!(
				await cli(
					...main,
					"storage",
					"local",
					"set",
					"get",
					localMarker,
					...webScope,
				)
			).includes(localMarker),
		);
		await cli(...main, "storage", "local", "set", "empty", "", ...webScope);
		await cli(
			...main,
			"storage",
			"local",
			"set",
			...webScope,
			"--",
			"--",
			"--literal",
		);
		await cli(
			...main,
			"storage",
			"local",
			"set",
			"__proto__",
			"safe",
			...webScope,
		);
		await cli(
			...main,
			"storage",
			"session",
			"set",
			"clear",
			sessionMarker,
			...webScope,
		);
		await cli(
			...neighbour,
			"storage",
			"session",
			"set",
			"clear",
			"same-origin-tab",
			...webScope,
		);
		await cli(
			...outside,
			"storage",
			"local",
			"set",
			"get",
			"another-origin",
			"--origin",
			other,
		);
		assert.equal(
			(await data(...neighbour, "storage", "local", "get", "get")).value,
			localMarker,
		);
		assert.equal(
			(await data(...outside, "storage", "local", "get", "get")).value,
			"another-origin",
		);
		assert.equal(
			(await data(...neighbour, "storage", "session", "get", "clear")).value,
			"same-origin-tab",
		);
		assert.equal(
			(await data(...main, "storage", "local", "get", "empty")).value,
			"",
		);
		assert.equal(
			(await data(...main, "storage", "local", "get", "missing")).value,
			null,
		);
		assert.equal(
			(await data(...main, "storage", "local", "get", "--", "--")).value,
			"--literal",
		);
		assert.deepEqual(
			(await data(...main, "storage", "local", "get")).map(
				(entry: { key: string }) => entry.key,
			),
			["--", "__proto__", "empty", "get"],
		);
		assert(
			!JSON.stringify(await data(...main, "storage", "local", "get")).includes(
				localMarker,
			),
		);
		assert(
			(await data(...main, "storage", "local", "get", "--values")).some(
				(entry: { value: string }) => entry.value === localMarker,
			),
		);
		await cli(...main, "frame", "switch", "fixture-frame");
		assert.equal(
			(await data(...main, "storage", "session", "get", "clear")).value,
			sessionMarker,
		);
		assert.match(
			await fail(
				...main,
				"storage",
				"session",
				"set",
				"clear",
				"blocked",
				"--origin",
				other,
			),
			/must match/,
		);
		assert.match(await fail(...main, "storage", "session", "clear"), /origin/i);
		assert.match(
			await fail(
				...main,
				"storage",
				"local",
				"clear",
				"--origin",
				`${origin}/echo`,
			),
			/must be an HTTP/,
		);

		const reset = await data(
			...main,
			"cookies",
			"clear",
			...cookieScope,
			"--path",
			"/scoped",
			"--name",
			"fixture",
		);
		assert.equal(reset.count, 1);
		assert.equal(await echo(neighbour, "/scoped/echo"), "fixture=root");
		assert.equal(await echo(outside, "/echo"), "outside=separate");
		assert.equal(
			(await data(...main, "storage", "session", "get", "clear")).value,
			sessionMarker,
		);
		assert.equal(
			(await data(...main, "storage", "local", "get", "get")).value,
			localMarker,
		);
		assert(hasWarning(await consoleFor(main), "127.0.0.1"));
		assert.equal((await requests(...main)).length, 1);

		const preview = await data(
			...main,
			"storage",
			"session",
			"clear",
			...webScope,
			"--dry-run",
		);
		assert.deepEqual(preview, {
			origin,
			type: "session",
			count: 1,
			dryRun: true,
		});
		assert.equal(
			(await data(...main, "storage", "session", "get", "clear")).value,
			sessionMarker,
		);
		assert.equal(
			(await data(...main, "storage", "local", "clear", "empty", ...webScope))
				.count,
			1,
		);
		assert.equal(
			(await data(...neighbour, "storage", "local", "get", "empty")).value,
			null,
		);
		assert.equal(
			(await data(...main, "storage", "local", "clear", ...webScope)).count,
			3,
		);
		assert.equal(
			(await data(...main, "storage", "session", "clear", ...webScope)).count,
			1,
		);
		assert.equal(
			(await data(...neighbour, "storage", "session", "get", "clear")).value,
			"same-origin-tab",
		);
		assert.equal(
			(await data(...outside, "storage", "local", "get", "get")).value,
			"another-origin",
		);
		assert.equal(await echo(main, "/echo"), "fixture=root");
		assert.equal((await data("tab", "list")).length, 3);
		assert(hasWarning(await consoleFor(main, "--clear"), "127.0.0.1"));
		assert.deepEqual(await consoleFor(main), []);
		assert(hasWarning(await consoleFor(outside), "localhost"));
		assert.equal((await requests(...main)).length, 1);
		await data(...main, "network", "requests", "--clear");
		assert.equal((await requests(...main)).length, 0);
		assert.equal((await requests(...outside)).length, 1);
		assert(hasWarning(await consoleFor(outside), "localhost"));
		assert.equal(await echo(main, "/echo"), "fixture=root");

		const path = join(scratch, "storage-parity.json");
		await Bun.write(
			path,
			JSON.stringify({
				steps: [
					{
						command: "storage local set",
						input: { key: "--flow", value: "--fixture", origin },
					},
					{ command: "storage local get", input: { key: "--flow" } },
					{
						command: "cookies set",
						input: { name: "flow", value: "synthetic", url: origin },
					},
					{ command: "cookies get", input: { domain: "127.0.0.1" } },
					{ command: "cookies clear", input: { name: "flow", url: origin } },
					{ command: "console", input: { clear: true } },
				],
			}),
		);
		await cli(...main, "flow", "run", path);
		assert.equal(
			(await data(...main, "storage", "local", "get", "--", "--flow")).value,
			"--fixture",
		);
		assert.equal(await echo(main, "/echo"), "fixture=root");
		assert.equal(
			(await data(...main, "cookies", "clear", ...cookieScope)).count,
			1,
		);
		assert.equal(await echo(main, "/echo"), "");
		assert.equal(await echo(outside, "/echo"), "outside=separate");

		// Revisit both the surviving tab's origin and an origin closed before wipe.
		await cli(...main, "eval", "sessionStorage.setItem('marker','one')");
		await cli(...outside, "eval", "localStorage.setItem('marker','two')");
		await cli(...outside, "tab", "close");
		await cli("wipe");
		for (const host of [origin, other]) {
			await cli(...main, "goto", host);
			assert.equal(
				await cli(
					...main,
					"eval",
					"[localStorage.length,sessionStorage.length,document.cookie.length].join(',')",
				),
				"0,0,0",
			);
		}
	} finally {
		fixture.stop(true);
	}
}
