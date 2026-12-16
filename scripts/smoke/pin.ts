import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";

type Harness = {
	command: (
		args: string[],
		stdin?: string,
		cwd?: string,
		envOverrides?: Record<string, string>,
	) => Promise<{ code: number; out: string; err: string }>;
	scratch: string;
	headed?: boolean;
};

export async function checkPinAndDialogs({
	command,
	scratch,
	headed,
}: Harness) {
	const project = await mkdtemp(join(scratch, "pin-"));
	const env = { BOATHOOK_STATE_DIR: join(project, "state") };
	const name = "pin";
	const fixture = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			const path = new URL(request.url).pathname.slice(1);
			return new Response(
				`<title>${path}</title>
<button id="mark" onclick="this.textContent='clicked'">Mark</button>
<input id="field">
<button id="alert" onclick="alert('alert fixture');document.title='alert done'">Alert</button>
<button id="confirm" onclick="document.title=String(confirm('confirm fixture'))">Confirm</button>
<button id="prompt" onclick="document.title=String(prompt('prompt fixture','default'))">Prompt</button>
<button id="before" onclick="window.onbeforeunload=()=>true">Beforeunload</button>`,
				{ headers: { "content-type": "text/html" } },
			);
		},
	});
	const url = (path: string) => new URL(path, fixture.url).href;
	const invoke = (args: string[], overrides: Record<string, string> = {}) =>
		command(args, undefined, project, { ...env, ...overrides });
	const run = async (args: string[], code = 0) => {
		const response = await invoke(args);
		assert.equal(response.code, code, JSON.stringify({ args, ...response }));
		return response.out;
	};
	const cli = (...args: string[]) => run(["--session", name, ...args]);
	const data = async (args: string[], code = 0) =>
		JSON.parse(await run(["--json", "--session", name, ...args], code));
	const scoped = (tabId: string, ...args: string[]) => [
		"--tab",
		tabId,
		...args,
	];
	const detail = async (...args: string[]) => (await data(args)).data;
	try {
		await run([
			"session",
			"start",
			name,
			"--url",
			url("original"),
			...(headed ? ["--headed"] : []),
		]);
		await cli("tab", "rename", "docs");
		const original = (await detail("tab", "list"))[0].tabId;
		await cli("tab", "new", url("other"), "--name", "other");
		const other = (await detail("tab", "list"))[1].tabId;
		assert.equal(await cli("--tab", "docs", "title"), "original");
		assert.equal(await cli(...scoped(original, "title")), "original");
		assert.equal(await cli(...scoped(original, "url")), url("original"));
		assert.equal(await cli("title"), "other");
		const chromeActive = async () =>
			JSON.parse(
				await cli(
					"page-eval",
					"await page.context().serviceWorkers().find(worker => worker.url().startsWith('chrome-extension://')).evaluate(async () => JSON.stringify((await chrome.tabs.query({ active: true })).map(({ id, index }) => ({ id, index }))))",
				),
			);
		await cli("--tab", "other", "tab", "switch");
		const foregroundB = await chromeActive();
		assert.equal(foregroundB.length, 1);
		assert.equal(foregroundB[0].index, 1);
		await cli(...scoped(original, "tab", "keep", "frozen"));
		assert.deepEqual(await chromeActive(), foregroundB);
		const selected = await detail("--tab", "docs", "tab", "switch");
		assert.deepEqual(selected, {
			tabId: original,
			activeTabId: original,
			name: "docs",
			index: 1,
			title: "original",
			url: url("original"),
		});
		assert.equal(await cli("title"), "original");

		const foregroundA = await chromeActive();
		assert.equal(foregroundA.length, 1);
		assert.equal(foregroundA[0].index, 0);
		await cli("type", "#field", "resumed");
		assert.equal(await cli("get", "value", "#field"), "resumed");
		assert.equal(await cli(...scoped(other, "get", "value", "#field")), "");
		await cli(...scoped(other, "click", "#mark"));
		assert.equal(await cli(...scoped(other, "text", "#mark")), "clicked");
		assert.equal(await cli("text", "#mark"), "Mark");
		assert.equal(await cli("title"), "original");
		assert.deepEqual(await chromeActive(), foregroundA);

		assert.equal(
			(await detail(...scoped(other, "tab", "switch"))).activeTabId,
			other,
		);
		assert.deepEqual(await chromeActive(), foregroundB);
		assert.equal(await cli("title"), "other");
		assert.equal(
			(await detail(...scoped(original, "tab", "switch"))).activeTabId,
			original,
		);
		assert.deepEqual(await chromeActive(), foregroundA);
		await cli(...scoped(other, "page-eval", "await page.bringToFront()"));
		assert.deepEqual(await chromeActive(), foregroundB);
		assert.equal(await cli("title"), "original");
		await cli("--tab", "docs", "tab", "switch");
		assert.deepEqual(await chromeActive(), foregroundA);
		console.log(
			"PASS: Chrome foreground B → frozen A → B → A follows switch, background click stays scoped and default input reaches A",
			{ foregroundA, foregroundB },
		);
		await cli(...scoped(original, "tab", "rename", "old-docs"));
		assert.equal(await cli(...scoped(original, "title")), "original");
		await cli(...scoped(original, "tab", "close"));
		assert.equal(await cli("title"), "other");
		await cli("tab", "new", url("replacement"), "--name", "docs");
		const replacement = (await detail("tab", "list")).find(
			(tab: { name?: string }) => tab.name === "docs",
		).tabId;
		assert.notEqual(replacement, original);
		const retired = await data(scoped(original, "title"), 2);
		assert.equal(retired.error.code, "TAB_GONE");
		assert.equal(await cli(...scoped(other, "title")), "other");
		assert.equal(await cli("title"), "replacement");
		assert.equal(
			(await data(["tab", "switch"], 2)).error.code,
			"INVALID_ARGUMENTS",
		);
		assert.equal(
			(await data(["--tab", "missing", "tab", "switch"], 2)).error.code,
			"TAB_NOT_FOUND",
		);
		const flowPath = join(project, "switch.json");
		await Bun.write(
			flowPath,
			JSON.stringify({
				steps: [
					{ command: "tab switch", tab: "other" },
					{ command: "title", tab: replacement },
					{ command: "title" },
				],
			}),
		);
		const flow = await detail("flow", "run", flowPath);
		assert.equal(flow.steps[0].response.data.activeTabId, other);
		assert.equal(flow.steps[1].response.data, "replacement");
		assert.equal(flow.steps[2].response.data, "other");
		assert.equal((await chromeActive())[0].id, foregroundB[0].id);
		await Bun.write(
			flowPath,
			JSON.stringify({ steps: [{ command: "title", tab: original }] }),
		);
		const failed = await data(["flow", "run", flowPath], 2);
		assert.equal(failed.data.steps[0].response.code, "TAB_GONE");

		assert.deepEqual(await detail(...scoped(other, "dialog", "status")), {
			autoMode: "none",
			tabId: other,
			waitingForDialog: false,
		});
		assert.deepEqual(await detail(...scoped(other, "dialog", "auto-accept")), {
			tabId: other,
			autoMode: "accept",
		});
		assert.equal(
			(await detail(...scoped(replacement, "dialog", "status"))).autoMode,
			"none",
		);
		await cli(...scoped(other, "click", "#alert"));
		assert.equal(await cli(...scoped(other, "title")), "alert done");
		await cli(...scoped(other, "click", "#confirm"));
		assert.equal(await cli(...scoped(other, "title")), "true");
		await cli(...scoped(other, "click", "#prompt"));
		assert.equal(await cli(...scoped(other, "title")), "default");
		await cli(...scoped(other, "click", "#before"));
		await cli(...scoped(other, "goto", url("accepted")));
		assert.equal(await cli(...scoped(other, "title")), "accepted");
		assert.deepEqual(await detail(...scoped(other, "dialog", "auto-dismiss")), {
			tabId: other,
			autoMode: "dismiss",
		});
		await cli(...scoped(other, "click", "#alert"));
		assert.equal(await cli(...scoped(other, "title")), "alert done");
		await cli(...scoped(other, "click", "#confirm"));
		assert.equal(await cli(...scoped(other, "title")), "false");
		await cli(...scoped(other, "click", "#prompt"));
		assert.equal(await cli(...scoped(other, "title")), "null");
		await cli(...scoped(other, "click", "#before"));
		const cancelledNavigation = await invoke([
			"--json",
			"--session",
			name,
			...scoped(other, "goto", url("dismissed")),
		]);
		assert.notEqual(cancelledNavigation.code, 0);
		assert.equal(await cli(...scoped(other, "url")), url("accepted"));
		assert.deepEqual(await detail(...scoped(other, "dialog", "auto-off")), {
			tabId: other,
			autoMode: "none",
		});
		const before = await detail(...scoped(other, "goto", url("manual")));
		assert.equal(before.type, "beforeunload");
		await detail(
			...scoped(other, "dialog", "accept", "--dialog-id", before.dialogId),
		);
		assert.equal(await cli(...scoped(other, "title")), "manual");
		const prompt = await detail(...scoped(other, "click", "#prompt"));
		assert.equal(prompt.type, "prompt");
		const wrongTab = await data(
			scoped(replacement, "dialog", "accept", "--dialog-id", prompt.dialogId),
			1,
		);
		assert.equal(wrongTab.error.code, "STALE_DIALOG");
		const attempts = await Promise.all(
			["once", "twice"].map((text) =>
				invoke([
					"--json",
					"--session",
					name,
					...scoped(
						other,
						"dialog",
						"accept",
						text,
						"--dialog-id",
						prompt.dialogId,
					),
				]),
			),
		);
		assert.equal(attempts.filter(({ code }) => code === 0).length, 1);
		assert.match(await cli(...scoped(other, "title")), /^(once|twice)$/);
		const timed = await detail(
			...scoped(other, "--timeout", "650", "click", "#confirm"),
		);
		assert.equal(timed.type, "confirm");
		const end = Date.now() + 4000;
		let status = "running";
		while (status !== "unknown" && Date.now() < end) {
			await Bun.sleep(100);
			const receipt = await detail(
				...scoped(other, "dialog", "status", "--action-id", timed.actionId),
			);
			status = receipt.status;
		}
		assert.equal(status, "unknown");
		assert.equal(
			(await detail(...scoped(other, "dialog", "status"))).waitingForDialog,
			false,
		);
		assert.equal(await cli(...scoped(other, "title")), "false");
		await Bun.write(
			flowPath,
			JSON.stringify({
				steps: [
					{ command: "dialog auto-accept", tab: replacement },
					{
						command: "click",
						tab: replacement,
						input: { selector: "#confirm" },
					},
					{ command: "title", tab: replacement },
				],
			}),
		);
		const automated = await detail("flow", "run", flowPath);
		assert.deepEqual(automated.steps[0].response.data, {
			tabId: replacement,
			autoMode: "accept",
		});
		assert.equal(automated.steps[2].response.data, "true");
		await run(["session", "stop", name]);
		await run(["session", "start", name]);
		assert.equal(
			(await detail(...scoped(replacement, "dialog", "status"))).autoMode,
			"none",
		);
		assert.equal(
			(await detail("tab", "list")).find(
				(tab: { active: boolean }) => tab.active,
			).tabId,
			other,
		);

		assert.match(await run(["help", "tab", "switch"]), /--tab TAB tab switch/);
		assert.match(
			await run(["help", "dialog"]),
			/alert, confirm, prompt and beforeunload/,
		);
		const { data: discovery } = JSON.parse(
			await run(["--json", "--llms-full"]),
		);
		assert.ok(discovery.globals.includes("--tab"));
		const discovered = (name: string) =>
			discovery.commands.find(
				(command: { name: string }) => command.name === name,
			);
		const tabs = discovered("tab");
		assert.equal(tabs.scope, undefined);
		assert.ok(tabs.subcommands.includes("switch"));
		assert.equal(tabs.actions.switch.scope, "session");
		assert.equal(tabs.actions.keep.scope, "page");
		assert.equal(tabs.actions.list.scope, "inspect");
		const dialogs = discovered("dialog");
		assert.equal(dialogs.scope, undefined);
		for (const action of [
			"accept",
			"dismiss",
			"status",
			"auto-accept",
			"auto-dismiss",
			"auto-off",
		]) {
			assert.ok(dialogs.subcommands.includes(action));
			assert.equal(dialogs.actions[action].scope, "page");
		}
		for (const shell of ["bash", "zsh", "fish"]) {
			const options = { COMPLETE: shell };
			assert.match(
				(await invoke(["--", "boathook", "tab", ""], options)).out,
				/switch/,
			);
			assert.match(
				(await invoke(["--", "boathook", "dialog", ""], options)).out,
				/auto-off/,
			);
			assert.match(
				(await invoke(["--", "boathook", "--ta"], options)).out,
				/--tab/,
			);
		}
		console.log(
			"PASS: stable tab ID, temporary and persistent selection, four dialog types and policy, one reply, timeout, Flow, help, discovery and completion",
		);
	} finally {
		await invoke(["session", "stop", name]);
		await invoke(["session", "remove", name, "--yes"]);
		fixture.stop(true);
		await rm(project, { recursive: true, force: true });
	}
}
