import assert from "node:assert/strict";
import { type Harness, snapshotRefs } from "./targets.ts";

export async function checkDialogs({ run, command, sessions }: Harness) {
	const name = "sequential-dialogs";
	sessions.add(name);
	const scope = ["--session", name];
	const cli = (...args: string[]) => run(...scope, ...args);
	const data = async (...args: string[]) =>
		JSON.parse(await run("--json", ...scope, ...args)).data;
	const error = async (...args: string[]) => {
		const result = await command(["--json", ...scope, ...args]);
		assert.notEqual(result.code, 0, JSON.stringify({ args, ...result }));
		return JSON.parse(result.out).error;
	};
	const fixture = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: (request) =>
			new URL(request.url).pathname === "/next"
				? new Response(
						// The AI snapshot requires a body. A late body can be read separately.
						`<title>Next</title><button>Continue</button><script>const body=document.body;body.remove();setTimeout(()=>document.documentElement.append(body),4500)</script>`,
						{ headers: { "Content-Type": "text/html" } },
					)
				: new Response(
						`<title>Ready</title>
        <button id="go" onclick="submitOnce()">Submit</button>
        <iframe id="panel" srcdoc="<button id='A' onclick='if(confirm(&quot;open&quot;)){document.title+=this.id;window.open(&quot;/next&quot;)}'>Submit</button><button id='B' onclick='document.title+=this.id'>Submit</button>"></iframe>
        <button id="auto" onclick="document.title=confirm('mode')?'yes':'no'">Auto</button>
        <script>let submissions=0;document.body.dataset.submissions="0";function submitOnce(){document.body.dataset.submissions=String(++submissions);alert('start');if(confirm('proceed'))document.title=submissions+':'+prompt('name');else document.title=submissions+':cancelled'}</script>`,
						{ headers: { "Content-Type": "text/html" } },
					),
	});
	try {
		await run("session", "start", name, "--url", fixture.url.href);
		const left = (await data("tab", "list"))[0].tabId;
		await cli("tab", "new", fixture.url.href, "--name", "right");
		const side = ["--tab", left];
		// Syntax errors need no live dialog. Keep unrelated CLI startup time
		// outside the pending action; stale and racing replies still use real IDs.
		for (const args of [
			["accept", "a", "b"],
			["dismiss", "a"],
			["accept", "--dialog-id"],
			["status", "--action-id"],
			["accept", "--dialog-id", "unused", "--dialog-id", "unused"],
			["status", "--action-id", "unused", "--action-id", "unused"],
		])
			assert.equal(
				(await error(...side, "dialog", ...args)).code,
				"INVALID_ARGUMENTS",
			);
		const first = await data(...side, "click", "#go");
		assert.equal(first.tabId, left);
		assert.equal(first.waitingForDialog, true);
		assert.equal(first.type, "alert");
		assert.equal(
			(await data(...side, "dialog", "status")).actionId,
			first.actionId,
		);
		assert.ok(first.actionId && first.dialogId);
		assert.equal(
			(await data(...side, "dialog", "status", "--action-id", first.actionId))
				.dialogId,
			first.dialogId,
		);
		assert.equal(await cli("title"), "Ready");
		assert.equal(
			(await error(...side, "--timeout", "300", "title")).code,
			"DIALOG_OPEN",
		);
		assert.equal(
			(await error("dialog", "dismiss", "--dialog-id", first.dialogId)).code,
			"STALE_DIALOG",
		);
		const attempts = await Promise.all(
			["accept", "accept"].map((action) =>
				command([
					"--json",
					...scope,
					...side,
					"dialog",
					action,
					"--dialog-id",
					first.dialogId,
				]),
			),
		);
		assert.equal(
			attempts.filter((x) => x.code === 0).length,
			1,
			JSON.stringify(attempts),
		);
		const second = JSON.parse(
			attempts.find((x) => x.code === 0)?.out ?? "null",
		).data;
		assert.equal(second.type, "confirm");
		assert.equal(second.actionId, first.actionId);
		assert.notEqual(second.dialogId, first.dialogId);
		assert.equal(
			(await error(...side, "dialog", "dismiss", "--dialog-id", first.dialogId))
				.code,
			"STALE_DIALOG",
		);
		assert.equal(
			(await data(...side, "dialog", "status")).dialogId,
			second.dialogId,
		);
		const third = await data(...side, "dialog", "accept");
		assert.equal(third.type, "prompt");
		assert.equal(third.actionId, first.actionId);
		assert.notEqual(third.dialogId, second.dialogId);
		const result = await data(
			...side,
			"dialog",
			"accept",
			"click",
			"--dialog-id",
			third.dialogId,
		);
		assert.equal(result.action.id, first.actionId);
		assert.equal(result.action.status, "completed");
		assert.deepEqual(result.result, {
			clicked: true,
			target: "#go",
			button: "left",
			clickCount: 1,
		});
		assert.equal(await cli(...side, "title"), "1:click");
		const status = await data(
			"dialog",
			"status",
			"--action-id",
			first.actionId,
		);
		assert.equal(status.status, "completed");
		assert.equal(status.tabId, left);
		assert.ok(!("message" in status || "result" in status));
		assert.equal(
			(await error("dialog", "status", "--action-id", "missing")).code,
			"ACTION_NOT_FOUND",
		);
		assert.match(
			await cli(...side, "click", "#go"),
			/Waiting for alert.*action a-/,
		);
		assert.match(await cli(...side, "dialog", "accept"), /Waiting for confirm/);
		assert.match(
			await cli(...side, "dialog", "dismiss"),
			/completed.*\nClicked #go/,
		);
		assert.equal(await cli(...side, "title"), "2:cancelled");
		for (const [mode, title] of [
			["auto-accept", "yes"],
			["auto-dismiss", "no"],
		] as const) {
			await cli("dialog", mode);
			assert.equal(await cli("click", "#auto"), "Clicked #auto");
			assert.equal(await cli("title"), title);
		}
		await cli("dialog", "auto-off");
		await cli("frame", "switch", "--selector", "#panel");
		const selected = snapshotRefs((await data("snapshot")).nodes).find(
			(node: { name: string }) => node.name === "Submit",
		);
		assert.ok(selected?.ref);
		await cli("eval", "document.body.prepend(document.getElementById('B'))");
		const confirmation = await data("--observe", "click", selected.ref);
		assert.equal(confirmation.type, "confirm");
		const opened = await data(
			"dialog",
			"accept",
			"--dialog-id",
			confirmation.dialogId,
		);
		assert.equal(opened.action.id, confirmation.actionId);
		assert.equal(opened.action.status, "completed");
		assert.equal(opened.observation.tabId, opened.activeTabId);
		assert.equal(opened.observation.status, "failed", JSON.stringify(opened));
		await cli("wait", "button");
		const retry = await data("snapshot");
		assert.equal(retry.tabId, opened.activeTabId);
		assert.equal(retry.revision, 1);
		assert.ok(
			snapshotRefs(retry.nodes).some((node) => node.name === "Continue"),
		);
		assert.equal(opened.action.tabId, confirmation.tabId);
		assert.notEqual(opened.activeTabId, confirmation.tabId);
		assert.deepEqual(opened.openedTabIds, [opened.activeTabId]);
		assert.equal(await cli("url"), new URL("/next", fixture.url).href);
		await cli("--tab", confirmation.tabId, "tab", "switch");
		assert.equal(await cli("eval", "document.title"), "A");
		await cli("frame", "main");
		assert.equal(await cli("eval", "document.body.dataset.submissions"), "0");
		const pending = await data("click", "#auto");
		assert.equal(pending.waitingForDialog, true);
		await run("session", "stop", name);
		await run("session", "start", name);
		assert.equal(
			(await error("dialog", "status", "--action-id", pending.actionId)).code,
			"ACTION_NOT_FOUND",
		);
		assert.equal(await cli("title"), "Ready");
		console.log(
			"PASS: one click, three sequential dialogs, two competing answers, pinned IDs, same-tab ordering, parallel tabs, automatic answers and shutdown",
		);
	} finally {
		fixture.stop(true);
		await run("session", "stop", name);
	}
}
