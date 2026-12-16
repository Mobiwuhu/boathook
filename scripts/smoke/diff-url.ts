import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type Harness, snapshotRefs } from "./targets.ts";

export async function checkDiffUrl({
	run,
	command,
	sessions,
	scratch,
}: Harness) {
	const name = "url-diff-fixture";
	sessions.add(name);
	const fixture = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			const pathname = new URL(request.url).pathname;
			let html =
				'<title>Active tab</title><button id="action" onclick="this.dataset.hit=1">Action</button>';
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
		const beforeSnapshot = await data("snapshot", "-i");
		const action = snapshotRefs(beforeSnapshot.nodes).find(
			(node) => node.name === "Action",
		);
		assert.ok(action?.ref);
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
		await cli("--snapshot-id", beforeSnapshot.snapshotId, "click", action.ref);
		assert.equal(
			await cli("eval", "document.querySelector('#action').dataset.hit"),
			"1",
		);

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
					{
						command: "diff url",
						input: { baseline: before, current: after, selector: "main" },
					},
				],
			}),
		);
		assert.equal((await data("flow", "run", flow)).summary.passed, 1);
		for (const args of [
			["diff"],
			["diff", "snapshot"],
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
			"PASS: URL diff checks structure, pixels, tolerance, Flow, scratch artifacts and active tab refs",
		);
	} finally {
		fixture.stop(true);
	}
}
