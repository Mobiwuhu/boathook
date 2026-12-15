import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type Harness, snapshotRefs } from "./targets.ts";

export async function checkDelta({ run, command, sessions, scratch }: Harness) {
	const name = "delta-fixture";
	sessions.add(name);
	const page =
		'<title>Delta fixture</title><main id="region"><h1>Heading</h1><button id="a" onclick="this.dataset.hit=1">Rename me</button><button id="b">Remove me</button><input type="checkbox" id="check" aria-label="Setting"></main><aside id="side"><p>Outside</p></aside><iframe id="embedded" name="frame" src="/child"></iframe>';
	const fixture = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			const pathname = new URL(request.url).pathname;
			let html = page;
			if (pathname === "/child")
				html = '<title>Child</title><button id="child">Frame control</button>';
			if (/^\/(left|right)\//.test(pathname)) {
				const left = pathname.startsWith("/left/");
				const label = left ? "Baseline deployment" : "Current deployment";
				html =
					'<title>Deploy</title><h1 style="background:' +
					(left ? "white" : "orange") +
					'">' +
					label +
					"</h1><main><p>" +
					pathname.split("/").at(-1) +
					"</p>" +
					(left
						? "<button>Retired control</button>"
						: '<a href="/new">New link</a>') +
					"</main>";
			}
			return new Response(html, { headers: { "content-type": "text/html" } });
		},
	});
	const address = (path: string) => new URL(path, fixture.url).href;
	const scope = ["--session", name];
	const cli = (...args: string[]) => run(...scope, ...args);
	const json = async (...args: string[]) =>
		JSON.parse(await run("--json", ...scope, ...args));
	const data = async (...args: string[]) => (await json(...args)).data;
	const delta = (...args: string[]) => data("snapshot", "--delta", ...args);
	const compare = (...args: string[]) => data("diff", "snapshot", ...args);
	const fail = async (code: string, ...args: string[]) => {
		const result = await command([
			"--json",
			...scope,
			"--timeout",
			"1500",
			...args,
		]);
		assert.notEqual(result.code, 0, JSON.stringify({ args, ...result }));
		if (code) assert.equal(JSON.parse(result.out).error.code, code, result.out);
	};
	try {
		await run("session", "start", name, "--url", fixture.url.href);
		await cli(
			"page-eval",
			"page.frameLocator('#embedded').locator('button').waitFor({state:'attached'})",
		);
		const firstTab = (await data("tab", "list"))[0].tabId;
		await fail("NO_BASELINE", "diff", "snapshot");
		const initial = await delta();
		assert.equal(initial.kind, "full");
		assert.equal(initial.reason, "no_baseline");
		const first = snapshotRefs(initial.nodes).find(
			(node) => node.name === "Rename me",
		);
		assert(first?.ref);
		const unchanged = await delta();
		assert.equal(unchanged.kind, "unchanged");
		assert.equal(unchanged.baseRevision, initial.revision);
		assert.ok(unchanged.refs.length);
		assert.ok(
			!unchanged.refs.some((entry: { ref: string }) => entry.ref === first.ref),
		);
		await fail("", "snapshot", "--delta", "--selector", "#missing");
		await cli(
			"--snapshot-id",
			unchanged.snapshotId,
			"assert",
			"visible",
			unchanged.refs[0].ref,
		);
		await fail("", "click", first.ref);
		await cli(
			"eval",
			"document.querySelector('#a').textContent='Renamed'; document.querySelector('#b').remove(); document.querySelector('#check').click(); document.querySelector('#region').insertAdjacentHTML('beforeend','<button>Add me</button>')",
		);
		const changed = await delta();
		assert.equal(changed.kind, "delta");
		assert.equal(changed.baseRevision, unchanged.revision);
		assert.ok(
			changed.added.some((node: { name: string }) => node.name === "Add me"),
		);
		assert.ok(
			changed.removed.some(
				(node: { name: string }) => node.name === "Remove me",
			),
		);
		const renamed = changed.changed.find(
			(entry: { before: { name: string } }) =>
				entry.before.name === "Rename me",
		);
		assert.equal(renamed.after.name, "Renamed");
		assert.ok(
			changed.changed.some(
				(entry: { after: { name: string; checked: boolean } }) =>
					entry.after.name === "Setting" && entry.after.checked,
			),
		);
		await cli("--snapshot-id", changed.snapshotId, "click", renamed.after.ref);
		assert.equal(
			await cli("eval", "document.querySelector('#a').dataset.hit"),
			"1",
		);
		await cli(
			"eval",
			"document.querySelector('#region').append(document.querySelector('#a'))",
		);
		const reordered = await compare();
		assert.equal(reordered.baseRevision, changed.revision);
		assert.deepEqual(reordered.added, []);
		assert.deepEqual(reordered.removed, []);
		assert.ok(
			reordered.changed.some(
				(entry: { moved?: boolean; after: { name: string } }) =>
					entry.moved && entry.after.name === "Renamed",
			),
		);
		assert.equal((await compare()).kind, "unchanged");

		const saved = await json("snapshot", "--delta", "--full");
		assert.equal(saved.data.kind, "full");
		assert.equal(saved.data.reason, undefined);
		const savedPath = join(scratch, "baseline.json");
		await Bun.write(savedPath, JSON.stringify(saved));
		const scoped = await delta("--selector", "#region", "-i");
		assert.equal(scoped.reason, "no_baseline");
		await fail("BASELINE_MISMATCH", "diff", "snapshot", "--selector", "#side");
		const inherited = await compare();
		assert.equal(inherited.baseRevision, scoped.revision);
		assert.equal(inherited.view.selector, "#region");
		assert.equal(inherited.view.interactive, true);
		assert.equal((await delta()).baseRevision, saved.data.revision);
		await cli("frame", "switch", "frame");
		await fail("NO_BASELINE", "diff", "snapshot");
		const frame = await delta();
		assert.equal(frame.reason, "no_baseline");
		await cli("frame", "main");
		assert.equal((await delta()).kind, "unchanged");
		await cli("frame", "switch", "frame");
		assert.equal((await delta()).baseRevision, frame.revision);
		await cli("frame", "main");

		await cli("tab", "new", fixture.url.href, "--name", "second");
		await fail("NO_BASELINE", "diff", "snapshot");
		assert.equal((await delta()).reason, "no_baseline");
		await cli("--tab", firstTab, "tab", "switch");
		assert.equal((await delta()).kind, "unchanged");
		await cli("reload");
		await fail("NO_BASELINE", "diff", "snapshot");
		assert.equal((await delta()).reason, "no_baseline");
		const crossDocument = await compare("--baseline", savedPath);
		assert.equal(crossDocument.baseline, "file");
		assert.equal(crossDocument.kind, "delta");
		assert.ok(
			!crossDocument.removed.some((node: { ref?: string }) => node.ref),
		);
		await fail(
			"FILE_NOT_FOUND",
			"diff",
			"snapshot",
			"--baseline",
			join(scratch, "missing.json"),
		);
		assert.equal((await compare()).baseRevision, crossDocument.revision);

		const anchor = await delta();
		const observation = await data("--observe", "click", "#a");
		assert.equal(observation.observation.status, "completed");
		const beforeUrl = await cli("url");
		const beforeTabs = await data("tab", "list");
		const before = address("/left/endpoint?q=kept");
		const after = address("/right/endpoint?q=kept");
		const structure = await data("diff", "url", before, after);
		assert.equal(structure.changed, true);
		assert.equal(structure.pages[0].baseline, before);
		assert.equal(structure.pages[0].current, after);
		assert.match(
			JSON.stringify(structure.pages[0].changes),
			/New link.*Retired control/,
		);
		assert.equal(structure.pages[0].visual, undefined);
		const tolerant = await data(
			"diff",
			"url",
			before,
			after,
			"--screenshot",
			"--threshold",
			"1",
		);
		assert.equal(tolerant.pages[0].visual.diffPixels, 0);
		assert.equal(tolerant.changed, true); // Structural changes are independent of color tolerance.
		const withImage = await data(
			"diff",
			"url",
			before,
			after,
			"--screenshot",
			"--full",
		);
		assert.ok(withImage.pages[0].visual.diffPixels > 0);
		assert.ok(await Bun.file(withImage.pages[0].visual.diffImagePath).exists());
		const diffRoot = dirname(
			dirname(withImage.pages[0].visual.currentScreenshot),
		);
		const outputs = async () =>
			(await readdir(diffRoot, { recursive: true })).sort();
		const beforeFailure = await outputs();
		await fail(
			"",
			"diff",
			"url",
			before,
			"http://127.0.0.1:1/",
			"--screenshot",
		);
		assert.deepEqual(await outputs(), beforeFailure);
		assert.equal(await cli("url"), beforeUrl);
		assert.deepEqual(
			(await data("tab", "list")).map(
				(entry: { tabId: string }) => entry.tabId,
			),
			beforeTabs.map((entry: { tabId: string }) => entry.tabId),
		);
		assert.equal((await delta()).baseRevision, anchor.revision);

		const paths = join(scratch, "deployment-pages.json");
		await Bun.write(
			paths,
			JSON.stringify({
				steps: [
					{ command: "goto", input: { url: "/{{page}}" } },
					{ command: "goto", input: { url: "/other" } },
				],
			}),
		);
		const deployment = await data(
			"diff",
			"url",
			address("/left/"),
			address("/right/"),
			"--flow",
			paths,
			"--var",
			"page=one",
			"--screenshot",
		);
		assert.deepEqual(
			deployment.pages.map((entry: { name: string }) => entry.name),
			["/one", "/other"],
		);
		assert.ok(
			deployment.pages.every((entry: { visual?: unknown }) => entry.visual),
		);
		const flow = join(scratch, "compare.json");
		await Bun.write(
			flow,
			JSON.stringify({
				steps: [
					{ command: "snapshot", input: { full: true } },
					{ command: "diff snapshot" },
					{
						command: "diff url",
						input: { baseline: before, current: after, selector: "main" },
					},
				],
			}),
		);
		assert.equal((await data("flow", "run", flow)).summary.passed, 3);
		for (const args of [
			["snapshot", "--full", "--full"],
			["diff"],
			["diff", "snapshot", "extra"],
			["diff", "url", before],
			["diff", "url", before, after, "--full"],
			["diff", "url", before, after, "--var", "page=one"],
			["diff", "url", before, after, "--screenshot", "--threshold", "1.1"],
			[
				"diff",
				"url",
				before,
				after,
				"--flow",
				paths,
				"--var",
				"missing-equals",
			],
		])
			await fail("INVALID_ARGUMENTS", ...args);
		console.log(
			"PASS: delta and diff share structural changes and isolate views, frames, tabs, documents, saved baselines, URLs and Flow",
		);
	} finally {
		fixture.stop(true);
	}
}
