import assert from "node:assert/strict";
import { join } from "node:path";
import { diffApply } from "just-diff-apply";
import { type Harness, snapshotRefs } from "./targets.ts";

export async function checkObservations({
	run,
	command,
	sessions,
	scratch,
}: Harness) {
	const name = "observe";
	sessions.add(name);
	const scope = ["--session", name];
	const cli = (...args: string[]) => run(...scope, ...args);
	const data = async (...args: string[]) =>
		JSON.parse(await run("--json", ...scope, ...args)).data;
	let nodes: Parameters<typeof snapshotRefs>[0] = [];
	let revision = 0;
	const observed = async (...args: string[]) => {
		const result = await data("--observe", ...args);
		assert.equal(result.action.status, "completed");
		if (args[0] === "click")
			assert.deepEqual(result.result, {
				clicked: true,
				target: args[1],
				button: "left",
				clickCount: 1,
			});
		const { observation } = result;
		assert.equal(observation.status, "completed", JSON.stringify(result));
		assert.equal(observation.tabId, result.activeTabId);
		assert.equal(observation.snapshot.tabId, result.activeTabId);
		assert(observation.snapshot.snapshotId);
		const snapshot = observation.snapshot;
		if (snapshot.kind === "full") nodes = snapshot.nodes;
		else {
			assert.equal(snapshot.baseRevision, revision);
			assert.equal(snapshot.nodes, undefined);
			if (snapshot.kind === "delta") diffApply(nodes, snapshot.patch);
			else assert.equal(snapshot.kind, "unchanged");
		}
		revision = snapshot.revision;
		return observation;
	};
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const path = new URL(request.url).pathname;
			if (path === "/missing") return new Response("missing", { status: 404 });
			if (path === "/slow" || path === "/save") {
				await Bun.sleep(path === "/slow" ? 3500 : 150);
				return new Response("Saved");
			}
			return new Response(
				`<title>Observe</title>
 <button id="save" onclick="fetch('/save').then(r=>r.text()).then(t=>this.textContent=t)">Save</button>
 <button id="bad" onclick="console.warn('fixture warn');fetch('/missing?secret=private').then(r=>r.text());throw new Error('broken fixture')">Fail</button>
 <button id="slow" onclick="document.title+='!';fetch('/slow').then(r=>r.text())">Slow</button>
 <input id="field" aria-label="Name"><input type="password" id="secret">
 <select id="channel" aria-label="Channel"><option>One</option><option>Two</option></select>
 <input type="file" aria-label="Upload"><iframe srcdoc="<button onclick='this.textContent=&quot;Done&quot;'>Child</button>"></iframe>`,
				{ headers: { "Content-Type": "text/html" } },
			);
		},
	});
	try {
		await run("session", "start", name, "--url", server.url.href);
		const saved = await observed("click", "#save");
		assert.equal(saved.network.settled, true);
		assert.equal(saved.network.requests, 1);
		assert.match(JSON.stringify(saved.snapshot), /Saved/);
		const filled = await observed("fill", "#secret", "private");
		assert.doesNotMatch(JSON.stringify(filled), /private/);
		assert.equal(filled.snapshot.kind, "unchanged");
		const errors = await observed("click", "#bad");
		assert.equal(errors.snapshot.kind, "unchanged");
		assert.equal(errors.snapshot.baseRevision, filled.snapshot.revision);
		assert.deepEqual(errors.network.failed, [
			{ method: "GET", status: 404, url: "/missing" },
		]);
		assert.match(JSON.stringify(errors.network.pageErrors), /broken fixture/);
		assert.match(await cli("console"), /fixture warn/);
		assert.match(
			await cli("network", "requests", "--status", "404"),
			/404.*missing/,
		);
		const retainedErrors = await data("console", "--exceptions");
		assert.match(JSON.stringify(retainedErrors), /broken fixture/);
		assert.deepEqual(await data("console", "--exceptions"), retainedErrors);
		assert.deepEqual(
			await data("console", "--exceptions", "--clear"),
			retainedErrors,
		);
		assert.deepEqual(await data("console", "--exceptions"), []);
		const waited = await observed("wait", "--text", "Saved");
		assert.equal(waited.snapshot.kind, "unchanged");
		assert.ok(snapshotRefs(nodes).some((node) => node.name === "Saved"));
		const slow = await observed("click", "#slow");
		assert.equal(slow.network.settled, false);
		assert.deepEqual(slow.network.pending, [{ method: "GET", url: "/slow" }]);
		assert.deepEqual(slow.network.pageErrors, []);
		assert.deepEqual(await data("--observe", "title"), { title: "Observe!" });
		assert.equal(await cli("title"), "Observe!");
		const timed = await data(
			"--timeout",
			"1100",
			"--observe",
			"click",
			"#slow",
		);
		assert.equal(timed.action.status, "completed");
		assert.equal(timed.observation.status, "timeout");
		assert.equal(timed.observation.network.requestIds.length, 1);
		assert.equal(timed.observation.network.truncated, false);
		assert.equal(await cli("title"), "Observe!!");
		const text = await cli("--timeout", "1100", "--observe", "click", "#slow");
		assert.match(text, /Action completed.*timeout.*Do not repeat/);
		const lastLine = text.trimEnd().split("\n").at(-1);
		assert(lastLine);
		const details = JSON.parse(lastLine);
		assert.equal(details.status, "timeout");
		assert.equal(details.network.requestIds.length, 1);
		assert.deepEqual(details.network.pending, [
			{ method: "GET", url: "/slow" },
		]);
		assert.equal(await cli("title"), "Observe!!!");
		const uploadFile = join(scratch, "observe.json");
		await Bun.write(uploadFile, "{}");
		assert.equal((await data("fill", "#field", "test")).observation, undefined);
		await cli("frame", "switch", "--selector", "iframe");
		const child = await observed("click", "button");
		assert.equal(child.snapshot.kind, "full");
		const done = snapshotRefs(child.snapshot.nodes).find(
			(node) => node.name === "Done",
		);
		assert(done?.ref);
		assert.doesNotMatch(JSON.stringify(child.snapshot), /Saved/);
		await cli("--snapshot-id", child.snapshot.snapshotId, "click", done.ref);
		await cli("frame", "main");
		console.log(
			"PASS: observation isolates requests, errors and frame refs, with independent CLI, JSON timeouts and no action replay",
		);
		await observed("form", "--data", JSON.stringify({ Name: "example" }));
		const field = snapshotRefs(nodes).find((node) => node.name === "Name");
		assert(field?.ref);
		await observed("hover", field.ref);
		await observed("select", "#channel", "Two");
		await observed("press", "Tab");
		await observed("scroll", "top");
		await observed("gesture", "swipe", "down", "--distance", "20");
		await observed(
			"find",
			"role",
			"button",
			"click",
			"--name",
			"Saved",
			"--exact",
		);
		const upload = snapshotRefs(nodes).find((node) => node.name === "Upload");
		assert(upload?.ref);
		await observed("upload", upload.ref, uploadFile);
		assert.equal(
			await cli(
				"eval",
				`document.querySelector('input[type=file]').files[0].name`,
			),
			"observe.json",
		);
		const next = new URL("/second?secret=private", server.url);
		assert.equal(
			(await observed("goto", next.href)).origin,
			next.origin + next.pathname,
		);
		await observed("back");
		await observed("forward");
		await observed("reload");
		for (const args of [
			["click", "#save"],
			["form", "--data", "{}"],
			["press", "Tab"],
			["goto", server.url.href],
		]) {
			const invalid = await command([
				"--json",
				...scope,
				...args,
				"--auto-snapshot",
			]);
			assert.equal(invalid.code, 2, invalid.out);
		}
		console.log(
			"PASS: observed navigation, locator, find, form, press, hover, scroll, gesture and upload share one snapshot contract",
		);
	} finally {
		server.stop(true);
		await run("session", "stop", name);
	}
}
