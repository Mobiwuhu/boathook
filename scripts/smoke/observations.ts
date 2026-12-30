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
	let submissions = 0;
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
			if (path === "/submit" && request.method === "POST") {
				submissions++;
				return new Response("Submitted");
			}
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
		await observed("viewport", "set", "800x600");
		const setup = await data(
			"--observe",
			"eval",
			`
document.querySelector('#field').focus();
document.addEventListener('keydown', async e => {
	if (e.isTrusted && e.shiftKey && e.key === 'Enter') {
		const response = await fetch('/submit', { method: 'POST' });
		document.querySelector('#save').textContent = await response.text();
	}
});
({ action: 'user data', result: 42 })`,
		);
		assert.deepEqual(setup.result, { action: "user data", result: 42 });
		assert.equal(setup.observation.status, "completed");
		const { tabId, snapshotId } = setup.observation.snapshot;
		const key = 'async page => { await page.keyboard.press("Shift+Enter") }';
		const send = ["--snapshot-id", snapshotId, "--observe", "run-code", key];
		const sent = await data(...send);
		assert.equal(sent.action.status, "completed");
		assert.equal(sent.observation.status, "completed");
		assert.equal(sent.observation.tabId, tabId);
		assert.equal(sent.observation.network.requests, 1);
		assert.match(JSON.stringify(sent.observation.snapshot), /Submitted/);
		const stale = await command(["--json", ...scope, ...send]);
		assert.equal(stale.code, 2);
		assert.equal(JSON.parse(stale.out).kind, "action");
		assert.equal(JSON.parse(stale.out).error.code, "STALE_REF");
		assert.equal(JSON.parse(stale.out).data.action.status, "not-started");
		assert.equal(submissions, 1);
		const thrown = await command([
			"--json",
			...scope,
			"--observe",
			"run-code",
			'await page.locator("#bad").click(); throw new Error("script stopped")',
		]);
		assert.notEqual(thrown.code, 0);
		const failure = JSON.parse(thrown.out);
		assert.equal(failure.kind, "action");
		assert.match(failure.error.message, /script stopped/);
		assert.equal(failure.data.action.status, "unknown");
		assert.equal(failure.data.observation.status, "skipped");
		assert.equal(await cli("run-code", "42"), "42");
		assert.equal(await data("eval", "42"), 42);
		const textScript = await cli("--observe", "run-code", "42");
		assert.match(textScript, /^42\s+Action completed.*completed/);
		const file = join(scratch, "tabs.ts");
		await Bun.write(
			file,
			`export default async ({page, context}) => {
			const other = await context.newPage();
			await other.setContent('<h1>Another tab</h1>');
			await other.bringToFront();
			await page.locator('#save').evaluate(el => el.textContent = 'Original tab');
			return { action: 'module', result: true };
		}`,
		);
		const module = await data(
			"--tab",
			tabId,
			"--observe",
			"run-code",
			"--filename",
			file,
		);
		assert.deepEqual(module.result, { action: "module", result: true });
		assert.equal(module.observation.tabId, tabId);
		assert.match(JSON.stringify(module.observation.snapshot), /Original tab/);
		assert.doesNotMatch(
			JSON.stringify(module.observation.snapshot),
			/Another tab/,
		);
		const inventory = await data("--tab", tabId, "tab", "list");
		assert.equal(inventory.length, 2);
		assert(inventory.some((entry: { tabId: string }) => entry.tabId === tabId));
		const other = inventory.find(
			(entry: { tabId: string }) => entry.tabId !== tabId,
		);
		assert(other);
		const online = () => data("--tab", other.tabId, "eval", "navigator.onLine");
		assert.equal(await online(), true);
		const scopedWrite = await command([
			"--json",
			...scope,
			"--tab",
			tabId,
			"offline",
			"on",
		]);
		assert.equal(scopedWrite.code, 2, scopedWrite.out);
		assert.equal(JSON.parse(scopedWrite.out).error.code, "INVALID_ARGUMENTS");
		assert.equal(await online(), true);
		const close = ["--observe", "run-code", "await page.close(); return false"];
		const batch = await command(
			["--json", ...scope, "batch"],
			[["--tab", tabId, ...close], ["title"]]
				.map((row) => JSON.stringify(row))
				.join("\n"),
		);
		assert.equal(batch.code, 0, batch.out);
		const [action, title] = batch.out
			.trimEnd()
			.split("\n")
			.map((line) => JSON.parse(line));
		assert.equal(action.kind, "action");
		assert.equal(action.ok, true);
		assert.equal(title.kind, "result");
		assert.equal(title.command, "title");
		const closed = action.data;
		assert.equal(closed.action.status, "completed");
		assert.equal(closed.result, false);
		assert.equal(closed.observation.tabId, tabId);
		assert.equal(closed.observation.status, "failed");
		assert.equal(closed.observation.error.code, "TAB_GONE");
		assert.equal(closed.observation.snapshot, undefined);
		const echo = await command(
			["--json", ...scope, "run-code", "async () => input", "--input", "-"],
			JSON.stringify(closed),
		);
		assert.equal(echo.code, 0, echo.out);
		assert.deepEqual(JSON.parse(echo.out), { ...action, kind: "result" });
		await cli("tab", "new", "about:blank");
		const recovery = await cli(...close);
		assert.match(recovery, /tab list.*Do not repeat/);
		assert.doesNotMatch(recovery, /snapshot/i);
		const gone = await command([
			"--json",
			...scope,
			"--tab",
			tabId,
			"video",
			"status",
		]);
		assert.equal(gone.code, 2);
		assert.equal(JSON.parse(gone.out).error.code, "TAB_GONE");
		console.log(
			"PASS: observed scripts report one action, preserve results and never substitute another tab",
		);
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
