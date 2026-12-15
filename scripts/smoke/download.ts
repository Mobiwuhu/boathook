import assert from "node:assert/strict";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { flattenSnapshot, type Harness } from "./targets.ts";

export async function checkDownload({
	run,
	command,
	sessions,
	scratch,
}: Harness) {
	const name = "files";
	const site = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(req) {
			const url = new URL(req.url);
			if (url.pathname === "/redirect")
				return Response.redirect(new URL("/file/beta", url).href, 302);
			if (url.pathname.startsWith("/file/")) {
				const id = url.pathname.slice(6);
				return new Response(id, {
					headers: {
						"content-disposition": `attachment; filename="${id}.txt"`,
						"content-type": "text/plain",
					},
				});
			}
			return new Response(
				`<!DOCTYPE html><body><a id="a" href="/file/alpha" download>Alpha</a>
   <a id="b" href="/file/beta" download>Beta</a>
   <a id="redirect" href="/redirect">Redirect</a><button id="nothing">Nothing</button>
   <button id="script" onclick="document.getElementById('b').click()">Export</button>
   ${url.pathname === "/" ? '<iframe id="frame" src="/nested"></iframe>' : ""}`,
				{ headers: { "content-type": "text/html" } },
			);
		},
	});
	const scope = ["--session", name, "--timeout", "5000"];
	const cli = (...args: string[]) => run(...scope, ...args);
	const data = async (...args: string[]) =>
		JSON.parse(await run("--json", ...scope, ...args)).data;
	const reject = async (args: string[], expected: RegExp) => {
		const result = await command([
			"--json",
			"--session",
			name,
			"--timeout",
			"1400",
			...args,
		]);
		assert.notEqual(result.code, 0, JSON.stringify({ args, ...result }));
		assert.match(result.out + result.err, expected);
	};
	sessions.add(name);
	try {
		await run("session", "start", name, "--url", site.url.href);
		await cli("click", "#a");
		await cli("wait", "150");
		const got = await data(
			"download",
			"#b",
			"saved/b.txt",
			"--expect-type",
			"text/plain",
			"--expect-min-size",
			"4",
			"--expect-max-size",
			"4",
		);
		assert.equal(got.path, await realpath(join(scratch, "saved/b.txt")));
		assert.equal(got.filename, "beta.txt");
		assert.equal(got.size, 4);
		assert.equal(got.mimeType, "text/plain");
		assert.equal(await Bun.file(got.path).text(), "beta");
		const old = await data(
			"wait",
			"--download",
			"old.txt",
			"--expect-type",
			"text/plain",
		);
		assert.equal(await Bun.file(old.path).text(), "alpha");
		await reject(["wait", "--download"], /WAIT_TIMEOUT/);
		await cli("click", "#a");
		const temp = await data("wait", "--download");
		assert.equal(await Bun.file(temp.path).text(), "alpha");
		await reject(["download", "#nothing", "nothing.txt"], /WAIT_TIMEOUT/);
		assert.equal(await Bun.file(join(scratch, "nothing.txt")).exists(), false);
		await reject(
			["download", "#a", "saved/b.txt", "--expect-type", "application/pdf"],
			/Expected type/,
		);
		await reject(
			["download", "#a", "saved/b.txt", "--expect-min-size", "6"],
			/size/i,
		);
		await reject(
			["download", "#a", "saved/b.txt", "--expect-max-size", "4"],
			/size/i,
		);
		assert.equal(await Bun.file(got.path).text(), "beta");
		for (const args of [
			["download", "#a"],
			["download", "#a", "path", "extra"],
			["wait", "--expect-type", "text/plain"],
			["wait", "--download", "path", "--state", "visible"],
			["download", "#a", "path", "--expect-max-size", "bad"],
			["wait", "--download", "a", "--download", "b"],
			[
				"download",
				"#a",
				"path",
				"--expect-type",
				"text/plain",
				"--expect-type",
				"text/plain",
			],
		])
			await reject(args, /INVALID_ARGUMENTS/);
		console.log(
			"PASS: a late wait claims one earlier download, direct clicks skip previous files and failed validations preserve destination bytes",
		);
		// A different download arrives while Playwright is waiting for the button
		// to be enabled. It belongs to the earlier action, even on this same page.
		await cli(
			"eval",
			`(() => { const button = document.querySelector('#script'); button.disabled = true; setTimeout(()=> document.querySelector('#a').click(), 600); setTimeout(()=> button.disabled=false, 1200); })()`,
		);
		assert.equal(
			(await data("download", "#script", "fresh.txt")).filename,
			"beta.txt",
		);
		assert.equal(
			(await data("wait", "--download", "earlier.txt")).filename,
			"alpha.txt",
		);
		await cli("frame", "switch", "--selector", "#frame");
		const ref = flattenSnapshot((await data("snapshot", "-i")).nodes).find(
			(n: { name: string }) => n.name === "Alpha",
		).ref;
		assert.equal(
			(await data("download", ref, "frame.txt")).filename,
			"alpha.txt",
		);
		await cli("frame", "main");
		assert.equal(
			(await data("download", "#script", "script.txt")).filename,
			"beta.txt",
		);
		assert.equal(
			(await data("download", "#redirect", "redirect.txt")).filename,
			"beta.txt",
		);
		const flow = join(scratch, "download.json");
		await Bun.write(
			flow,
			JSON.stringify({
				steps: [
					{ command: "click", input: { ref: "#b" } },
					{
						command: "wait",
						input: { download: "flow-b.txt", expectMinSize: 4 },
					},
					{
						command: "download",
						input: { selector: "#a", path: "flow-a.txt" },
					},
				],
			}),
		);
		assert.equal((await data("flow", "run", flow)).summary.passed, 3);
		assert.equal(await Bun.file(join(scratch, "flow-b.txt")).text(), "beta");
		assert.equal(await Bun.file(join(scratch, "flow-a.txt")).text(), "alpha");
		await cli("tab", "rename", "first");
		await cli("tab", "new", site.url.href, "--name", "second");
		await Promise.all([
			cli("--tab", "first", "click", "#a"),
			cli("--tab", "second", "click", "#b"),
		]);
		const [a, b] = await Promise.all([
			data("--tab", "second", "wait", "--download", "y.txt"),
			data("--tab", "first", "wait", "--download", "x.txt"),
		]);
		assert.equal(await Bun.file(a.path).text(), "beta");
		assert.equal(await Bun.file(b.path).text(), "alpha");
		console.log(
			"PASS: downloads respect child frame refs, redirects, script triggers, Flow paths and concurrent tab isolation",
		);
	} finally {
		site.stop(true);
		await run("session", "stop", name);
		await run("session", "remove", name, "--yes");
		sessions.delete(name);
	}
}
