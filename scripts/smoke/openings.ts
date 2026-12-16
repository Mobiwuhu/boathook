import assert from "node:assert/strict";
import { join } from "node:path";
import { type Harness, snapshotRefs } from "./targets.ts";

type Entry = {
	tabId: string;
	active: boolean;
	openerTabId?: string;
	url: string;
};

export async function checkOpenings({
	run,
	command,
	sessions,
	scratch,
}: Harness) {
	const serve = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			const path = new URL(request.url).pathname;
			return new Response(
				path === "/"
					? `<title>Source</title>
      <a target="_blank" href="/new">New</a>
      <script>document.body.dataset.binding = typeof window.boathookClick</script>
      <button onclick="window.open('/one')">One</button>
      <input type="checkbox" id="box" data-testid="box-c" onclick="window.open('/checked')">
      <button id="many" onclick="window.open('/a');window.open('/b')">Many</button>
      <button id="later" onclick="setTimeout(()=>{window.open('/later');document.querySelector('#next').disabled=false},600)">Later</button>
      <button id="next" disabled onclick="document.title='Next'">Next</button>
      <iframe id="source-frame" srcdoc="<a target='_blank' href='/from-frame'>Frame link</a>"></iframe>`
					: `<title>Destination</title><p>Opened ${path}</p>`,
				{ headers: { "Content-Type": "text/html" } },
			);
		},
	});
	const name = "openings";
	sessions.add(name);
	const scope = ["--session", name];
	const cli = (...args: string[]) => run(...scope, ...args);
	const data = async (...args: string[]) =>
		JSON.parse(await run("--json", ...scope, ...args)).data;
	const list = async (): Promise<Entry[]> => data("tab", "list");
	try {
		await run("session", "start", name, "--url", serve.url.href);
		const source = (await list())[0].tabId;
		assert.equal(
			await cli("eval", "document.body.dataset.binding"),
			"undefined",
		);
		for (const args of [
			["check", "#box"],
			["find", "testid", "box-c", "check"],
			["find", "nth", "0", "#box", "check"],
		]) {
			await cli("eval", "document.querySelector('#box').checked=false");
			assert.deepEqual(await data(...args), { checked: true, changed: true });
			assert.equal(await cli("title"), "Source");
			const deadline = performance.now() + 5000;
			let popup: Entry | undefined;
			do {
				const tabs = await list();
				assert.equal(tabs.find((tab) => tab.active)?.tabId, source);
				popup = tabs.find((tab) => tab.url.endsWith("/checked"));
				if (!popup) await Bun.sleep(40);
			} while (!popup && performance.now() < deadline);
			assert.equal(popup?.openerTabId, source, args.join(" "));
			assert.ok(popup);
			await cli("--tab", popup.tabId, "tab", "close");
		}
		const original = snapshotRefs((await data("snapshot")).nodes).find(
			(node: { name: string }) => node.name === "One",
		).ref;
		const receipt = await data("click", "a");
		assert.equal(receipt.action.tabId, source);
		assert.equal(receipt.action.status, "completed");
		const current = receipt.activeTabId;
		assert.notEqual(source, current);
		assert.deepEqual(receipt.openedTabIds, [current]);
		const destination = (await list()).find((tab) => tab.active);
		assert.equal(destination?.tabId, current);
		assert.equal(destination?.openerTabId, source);
		assert.equal(await cli("title"), "Destination");
		const stale = await command(["--json", ...scope, "click", original]);
		assert.equal(JSON.parse(stale.out).error.code, "STALE_REF");
		assert.equal((await list()).length, 2);
		const background = await data(
			"--tab",
			source,
			"find",
			"role",
			"button",
			"click",
			"--name",
			"One",
			"--exact",
		);
		assert.equal(background.activeTabId, current);
		assert.equal(background.action.tabId, source);
		assert.equal(background.openedTabIds.length, 1);
		assert.notEqual(background.openedTabIds[0], current);
		await cli("--tab", source, "tab", "switch");
		const pinned = await data("--tab", source, "click", "a");
		assert.equal(pinned.activeTabId, source);
		assert.equal(pinned.openedTabIds.length, 1);
		assert.notEqual(pinned.openedTabIds[0], source);
		const multiple = await data("click", "#many");
		// Chrome can block the second popup. Two intents still preclude following the first.
		assert.equal(multiple.activeTabId, source);
		assert.ok(multiple.openedTabIds.length >= 1);
		await cli("click", "#later");
		// While this locator is waiting, a timer from the previous gesture opens a tab.
		await cli("click", "#next");
		assert.equal(await cli("title"), "Next");
		const deadline = performance.now() + 5000;
		for (;;) {
			const tabs = await list();
			assert.equal(tabs.find((tab) => tab.active)?.tabId, source);
			const delayed = tabs.find((tab) => tab.url.endsWith("/later"));
			if (delayed) {
				assert.equal(delayed.openerTabId, source);
				break;
			}
			assert.ok(
				performance.now() < deadline,
				"delayed popup was not registered",
			);
			await Bun.sleep(40);
		}
		assert.match(
			await cli("find", "role", "button", "--name", "One"),
			/Opened: t-.*Current: t-/,
		);
		assert.equal(await cli("title"), "Destination");
		await cli("--tab", source, "tab", "switch");
		await cli("frame", "switch", "--selector", "#source-frame");
		const fromFrame = await data("click", "a");
		assert.equal(fromFrame.action.tabId, source);
		assert.deepEqual(fromFrame.openedTabIds, [fromFrame.activeTabId]);
		assert.equal(await cli("url"), new URL("/from-frame", serve.url).href);
		await cli("--tab", source, "tab", "switch");
		await cli("frame", "main");
		const file = join(scratch, "openings.json");
		await Bun.write(
			file,
			JSON.stringify({
				steps: [
					{ command: "click", input: { selector: "a" } },
					{ command: "wait", input: { target: "p" } },
				],
			}),
		);
		await cli("flow", "run", file);
		assert.equal(await cli("title"), "Destination");
		console.log(
			"PASS: clicks and flows follow one prepared popup, exclude pinned, background, ambiguous and late opens, and reject foreign refs",
		);
	} finally {
		serve.stop(true);
		await run("session", "stop", name);
	}
}
