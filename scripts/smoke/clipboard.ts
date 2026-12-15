import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { type Harness, snapshotRefs } from "./targets.ts";

export async function checkClipboard({
	run,
	command,
	sessions,
	scratch,
}: Harness) {
	const first = "clip-one";
	const second = "clip-two";
	sessions.add(first);
	sessions.add(second);
	const scope = ["--session", first];
	const cli = (...args: string[]) => run(...scope, ...args);
	const data = async (...args: string[]) =>
		JSON.parse(await run("--json", ...scope, ...args)).data;
	const other = async (...args: string[]) =>
		JSON.parse(await run("--json", "--session", second, ...args)).data;
	const fail = async (...args: string[]) => {
		const result = await command(["--json", ...scope, ...args]);
		assert.notEqual(result.code, 0, JSON.stringify({ args, ...result }));
		return result.out + result.err;
	};
	const payload = "--synthetic α\nsecond line";
	const received: Array<Array<{ name: string; text: string }>> = [];
	const site = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (request.method === "POST") {
				const form = await request.formData();
				const files = form
					.getAll("files")
					.filter((file) => file instanceof File);
				received.push(
					await Promise.all(
						files.map(async (file) => ({
							name: file.name,
							text: await file.text(),
						})),
					),
				);
				return new Response("received");
			}
			return new Response(
				'<title>Clipboard fixture</title><label for="files">Fixture files</label>' +
					'<form id="upload"><input id="files" name="files" type="file" multiple>' +
					'<button id="send">Send</button></form><textarea id="editor">original</textarea>' +
					'<input id="private" type="password" value="sample-password"><div id="text">first selected passage last</div>' +
					'<div id="rich" contenteditable="true">original</div><button id="disallowed">Read only</button>' +
					'<div id="status"></div><script>' +
					'const events = []; const record = entry => { events.push(entry); document.body.dataset.events = JSON.stringify(events); }; document.addEventListener("paste", event => record(["paste", event.clipboardData.getData("text/plain")]));' +
					'document.addEventListener("input", event => record(["input", event.target.id]));' +
					'document.querySelector("#upload").addEventListener("submit", async event => { event.preventDefault(); const response = await fetch("/upload", { method:"POST", body:new FormData(event.target) }); statusMessage(await response.text()); });' +
					'function statusMessage(text) { document.querySelector("#status").textContent = text; }' +
					"</script>",
				{
					headers: {
						"content-type": "text/html",
						"permissions-policy": "clipboard-read=(), clipboard-write=()",
					},
				},
			);
		},
	});
	const files = [join(scratch, "a.txt"), join(scratch, "b space.txt")];
	const path = join(scratch, "clipboard-flow.json");
	const directory = join(scratch, "file-directory");
	try {
		await mkdir(directory);
		await Bun.write(join(directory, "existing.txt"), "directory fixture");
		await Promise.all([
			Bun.write(files[0], "file-a"),
			Bun.write(files[1], "file-b"),
		]);
		await run("session", "start", first, "--url", site.url.href);
		await run("session", "start", second, "--url", site.url.href);
		await cli("tab", "rename", "main");
		await cli("tab", "new", site.url.href, "--name", "sibling");
		const main = ["--tab", "main"];
		const sibling = ["--tab", "sibling"];
		assert.deepEqual(await data("clipboard", "read"), {
			source: "session",
			hasText: false,
			length: 0,
		});
		assert.match(await fail("clipboard", "paste"), /no text/i);
		assert.match(await fail("clipboard", "write"), /text|usage/i);
		assert.match(await fail("clipboard", "write", "a", "b"), /positional/i);
		assert.match(
			await fail("clipboard", "read", "--text", "--text"),
			/Repeated option/,
		);
		assert.deepEqual(await data("clipboard", "write", "--", payload), {
			source: "session",
			length: payload.length,
		});
		assert.deepEqual(await data(...sibling, "clipboard", "read"), {
			source: "session",
			hasText: true,
			length: payload.length,
		});
		assert.deepEqual(await data(...sibling, "clipboard", "read", "--text"), {
			source: "session",
			text: payload,
		});
		assert.deepEqual(await other("clipboard", "read"), {
			source: "session",
			hasText: false,
			length: 0,
		});
		assert(!(await cli("clipboard", "read")).includes(payload));
		await cli(
			...main,
			"eval",
			"document.querySelector('#editor').focus(); document.querySelector('#editor').select()",
		);
		const paste = await data(...main, "clipboard", "paste");
		assert.deepEqual(paste, {
			source: "session",
			length: payload.length,
			handledByPage: false,
		});
		assert.equal(
			await cli(...main, "eval", "document.querySelector('#editor').value"),
			payload,
		);
		const events = JSON.parse(
			await cli(...main, "eval", "document.body.dataset.events"),
		);
		assert.deepEqual(
			events.filter(([event]: [string]) => event === "paste"),
			[["paste", payload]],
		);
		assert(
			events.some(
				([event, target]: [string, string]) =>
					event === "input" && target === "editor",
			),
		);
		await cli(
			...main,
			"eval",
			"document.querySelector('#editor').setSelectionRange(2, 11)",
		);
		assert.equal((await data(...main, "clipboard", "copy")).length, 9);
		assert.equal(
			(await data("clipboard", "read", "--text")).text,
			payload.slice(2, 11),
		);
		await cli(
			...main,
			"eval",
			"document.querySelector('#editor').setSelectionRange(0, 0)",
		);
		assert.match(
			await fail(...main, "clipboard", "copy"),
			/No text is selected/,
		);
		assert.equal(
			(await data("clipboard", "read", "--text")).text,
			payload.slice(2, 11),
		);
		await cli(
			...main,
			"eval",
			"document.querySelector('#private').focus(); document.querySelector('#private').select()",
		);
		assert.match(await fail(...main, "clipboard", "copy"), /password/);
		await cli(
			...main,
			"eval",
			"document.querySelector('#disallowed').focus(); const range = document.createRange(); range.setStart(document.querySelector('#text').firstChild,6); range.setEnd(document.querySelector('#text').firstChild,22); window.getSelection().removeAllRanges(); window.getSelection().addRange(range)",
		);
		await cli(...main, "clipboard", "copy");
		assert.equal(
			(await data("clipboard", "read", "--text")).text,
			"selected passage",
		);
		await cli(...main, "eval", "document.querySelector('#disallowed').focus()");
		assert.match(await fail(...main, "clipboard", "paste"), /writable text/);
		await cli(
			...main,
			"eval",
			"document.querySelector('#rich').focus(); document.execCommand('selectAll')",
		);
		assert.equal((await data(...main, "clipboard", "paste")).length, 16);
		assert.equal(
			await cli(...main, "eval", "document.querySelector('#rich').textContent"),
			"selected passage",
		);
		await cli(
			...main,
			"eval",
			"document.querySelector('#editor').addEventListener('paste', event => { event.preventDefault(); event.target.value = 'handled:' + event.clipboardData.getData('text/plain'); }, {once:true}); document.querySelector('#editor').focus()",
		);
		assert.equal(
			(await data(...main, "clipboard", "paste")).handledByPage,
			true,
		);
		assert.equal(
			await cli(...main, "eval", "document.querySelector('#editor').value"),
			"handled:selected passage",
		);

		// Chrome's document policy denies both system operations before navigator.clipboard is called.
		for (const permission of ["clipboard-read", "clipboard-write"]) {
			assert.equal(
				await cli(
					...main,
					"eval",
					`navigator.permissions.query({name:${JSON.stringify(permission)}}).then(result => result.state)`,
				),
				"denied",
			);
		}
		const system = ["--system", "--origin", site.url.origin];
		assert.match(
			await fail(...main, "clipboard", "read", "--system"),
			/--origin/,
		);
		assert.match(
			await fail(
				...main,
				"clipboard",
				"read",
				"--system",
				"--origin",
				"http://localhost",
			),
			/must match/,
		);
		assert.match(
			await fail(...main, "clipboard", "read", ...system),
			/not granted clipboard access/,
		);
		assert.match(
			await fail(...main, "clipboard", "write", "synthetic", ...system),
			/not granted clipboard access/,
		);
		assert.match(
			await fail(...main, "clipboard", "copy", ...system),
			/not granted clipboard access/,
		);
		assert.match(
			await fail(...main, "clipboard", "paste", ...system),
			/not granted clipboard access/,
		);
		assert.equal(
			await cli(...main, "eval", "document.querySelector('#editor').value"),
			"handled:selected passage",
		);
		assert.equal(
			(await data("clipboard", "read", "--text")).text,
			"selected passage",
		);

		await cli(...main, "upload", "#files", "b space.txt", "a.txt");
		assert.equal(
			await cli(
				...main,
				"eval",
				"Array.from(document.querySelector('#files').files, f => f.name).join(',')",
			),
			"b space.txt,a.txt",
		);
		assert.match(
			await fail(...main, "upload", "#files", "a.txt", "missing.txt"),
			/does not exist/,
		);
		assert.match(
			await fail(...main, "upload", "#files", directory),
			/does not support directories/,
		);
		assert.equal(
			await cli(
				...main,
				"eval",
				"Array.from(document.querySelector('#files').files, f => f.name).join(',')",
			),
			"b space.txt,a.txt",
		);
		await cli(...main, "click", "#send");
		await cli(...main, "wait", "--text", "received");
		assert.deepEqual(received[0], [
			{ name: "b space.txt", text: "file-b" },
			{ name: "a.txt", text: "file-a" },
		]);
		const snapshot = await data(...main, "snapshot");
		const field = snapshotRefs(snapshot.nodes).find(
			(node) => node.name === "Fixture files" && node.role === "button",
		);
		assert(field?.ref, JSON.stringify(snapshot.nodes));
		await cli(...main, "upload", field.ref, "a.txt", "b space.txt");
		assert.equal(
			await cli(
				...main,
				"eval",
				"Array.from(document.querySelector('#files').files, f => f.name).join(',')",
			),
			"a.txt,b space.txt",
		);
		assert.match(await fail(...main, "upload", "#files"), /file|usage/i);

		await Bun.write(
			path,
			JSON.stringify({
				steps: [
					{ command: "clipboard write", input: { text: "--from-flow" } },
					{ command: "clipboard read", input: { text: true } },
					{
						command: "eval",
						input: {
							expression:
								"document.querySelector('#editor').focus(); document.querySelector('#editor').select()",
						},
					},
					{ command: "clipboard paste" },
					{
						command: "eval",
						input: { expression: "document.querySelector('#editor').select()" },
					},
					{ command: "clipboard copy" },
					{
						command: "upload",
						input: { target: "#files", files: ["b space.txt", "a.txt"] },
					},
				],
			}),
		);
		await cli(...main, "flow", "run", path);
		assert.equal(
			(await data(...sibling, "clipboard", "read", "--text")).text,
			"--from-flow",
		);
		assert.equal(
			await cli(
				...main,
				"eval",
				"Array.from(document.querySelector('#files').files, f => f.name).join(',')",
			),
			"b space.txt,a.txt",
		);
		await cli("clipboard", "write", "");
		assert.deepEqual(await data("clipboard", "read", "--text"), {
			source: "session",
			text: "",
		});
		await cli("clipboard", "write", "wipe-me");
		await cli("wipe");
		assert.equal((await data("clipboard", "read")).hasText, false);
		await cli("clipboard", "write", "stop-me");
		await run("session", "stop", first);
		await run("session", "start", first, "--url", site.url.href);
		assert.equal((await data("clipboard", "read")).hasText, false);
	} finally {
		site.stop(true);
	}
}
