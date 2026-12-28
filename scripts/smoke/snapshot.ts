import assert from "node:assert/strict";
import type { Harness } from "./targets.ts";

type Node = {
	role: string;
	name: string;
	ref?: string;
	hint?: string;
	matchPath?: number[];
	checked?: boolean;
	selected?: boolean;
	expanded?: boolean;
	disabled?: boolean;
	value?: string;
	url?: string;
	truncated?: boolean;
	children?: Node[];
};
function flatten(nodes: Node[]): Node[] {
	return nodes.flatMap((node) => [node, ...flatten(node.children ?? [])]);
}
function byName(nodes: Node[], name: string) {
	const found = nodes.find((node) => node.name === name);
	assert.ok(found, JSON.stringify({ name, nodes }));
	return found;
}

export async function checkSnapshot({ run, command, sessions }: Harness) {
	const name = "snapshot-fixture";
	sessions.add(name);
	let saves = 0;
	const fixture = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			const { pathname } = new URL(request.url);
			if (pathname === "/batch")
				return new Response(
					`<title>Batch</title><button id="save" onclick="fetch('/batch-save', {method:'POST'})">Save</button>`,
					{ headers: { "content-type": "text/html" } },
				);
			if (pathname === "/batch-save" && request.method === "POST") {
				saves++;
				return new Response(null, { status: 204 });
			}
			const html =
				pathname === "/frames/nested"
					? '<title>Nested</title><div id="nested"><a href="next?token=hidden#secret">Nested destination</a><button onclick="this.dataset.clicked=1">Nested action</button><input aria-label="Nested field" value="in-frame"><input autocomplete="cc-number" aria-label="Nested card" value="frame-demo"></div>'
					: pathname === "/child"
						? '<title>Child</title><main id="child"><p>Child only text</p><iframe sandbox="allow-scripts" src="/frames/nested"></iframe></main>'
						: `<!doctype html><title>Snapshot fixture</title>
						<style>dialog,[role=dialog]{position:fixed;left:50px;top:50px;width:180px;height:100px}[role=dialog]{background:white}[data-top]{z-index:20}</style>
						<main id="region"><h1>Fixture heading</h1><p>Visible prose</p><div role="group"><button id="anon" data-testid="icon-action" onclick="this.dataset.clicked=1"><svg width="20" height="20"><circle r="5" /></svg></button></div>
						<table aria-label="Orders"><tr id="first"><td>Order 42</td><td><button id="edit42" onclick="this.dataset.clicked=1">Edit</button></td></tr><tr id="second"><td>Order 83</td><td><button id="edit83" onclick="this.dataset.clicked=1">Edit</button></td></tr></table>
						<input aria-label="Ordinary" value="before"><input aria-label="Secret control" type="password" value="password-demo"><input aria-label="Card" autocomplete="cc-number" value="credit-card-demo">
						<label id="verify">One-time verification code</label><input aria-labelledby="verify" value="otp-demo">
						<input type="checkbox" id="check" aria-label="Checked setting"><select aria-label="Choice"><option>First</option><option selected>Second</option></select>
						<button id="disabled" disabled>Disabled button</button><button id="expand" aria-expanded="false" onclick="this.setAttribute('aria-expanded','true')">Expand button</button>
						<a href="/dest?token=sensitive-url#section">Destination</a><a role="link">No href</a><a href="https://sample:password@127.0.0.1/path?bad=1">With credentials</a>
						<iframe src="/child" name="child"></iframe></main><aside id="background"><button id="outside" onclick="this.dataset.clicked=1">Background action</button></aside>
						<dialog id="dialog" aria-label="Blocking dialog"><button id="close" onclick="this.closest('dialog').close()">Close dialog</button></dialog>
						<div role="dialog" aria-modal="true" aria-label="Lower modal" id="lower" hidden><button>Low action</button></div>
						<div role="dialog" aria-modal="true" aria-label="Top modal" id="top" data-top hidden><button>Top action</button></div>`;
			return new Response(html, { headers: { "content-type": "text/html" } });
		},
	});
	const scope = ["--session", name];
	const cli = (...args: string[]) => run(...scope, ...args);
	const json = async (...args: string[]) =>
		JSON.parse(await run("--json", ...scope, ...args)).data;
	const read = async (...args: string[]) => {
		const { nodes, ...metadata } = await json("snapshot", ...args);
		return { nodes: flatten(nodes), tree: nodes as Node[], ...metadata };
	};
	const fail = async (...args: string[]) => {
		const reply = await command([
			"--json",
			...scope,
			"--timeout",
			"1400",
			...args,
		]);
		assert.notEqual(reply.code, 0, JSON.stringify({ args, ...reply }));
		return JSON.parse(reply.out).error;
	};
	try {
		await run("session", "start", name, "--url", fixture.url.href);
		await cli(
			"run-code",
			"page.frameLocator('iframe').frameLocator('iframe').getByRole('button').waitFor({ state: 'attached' })",
		);
		const initial = await read();
		byName(initial.nodes, "Visible prose");
		assert.equal(byName(initial.nodes, "Ordinary").value, "before");
		assert.equal(byName(initial.nodes, "Secret control").value, undefined);
		assert.equal(byName(initial.nodes, "Card").value, undefined);
		assert.equal(byName(initial.nodes, "Nested field").value, "in-frame");
		assert.equal(byName(initial.nodes, "Nested card").value, undefined);
		assert.equal(byName(initial.nodes, "Disabled button").disabled, true);
		assert.equal(byName(initial.nodes, "Expand button").expanded, false);
		assert.equal(byName(initial.nodes, "Checked setting").checked, false);
		assert.equal(byName(initial.nodes, "First").selected, false);
		assert.equal(byName(initial.nodes, "Second").selected, true);
		assert.equal(byName(initial.nodes, "Destination").url, undefined);
		assert.doesNotMatch(
			JSON.stringify(initial),
			/password-demo|credit-card-demo|otp-demo|frame-demo/,
		);
		const anonymous = initial.nodes.find(
			(node: Node) =>
				node.role === "button" &&
				!node.name &&
				node.hint?.includes("icon-action"),
		);
		assert.ok(anonymous?.ref, JSON.stringify(initial));
		await cli("click", anonymous.ref);
		assert.equal(
			await cli("eval", "document.querySelector('#anon').dataset.clicked"),
			"1",
		);
		const reorder = initial.nodes.find(
			(node: Node) => node.name === "Edit" && node.hint?.includes("Order 42"),
		);
		assert.ok(reorder?.ref, JSON.stringify(initial));
		await cli(
			"eval",
			"const row = document.querySelector('#second'); row.parentElement.prepend(row)",
		);
		await cli("click", reorder.ref);
		assert.equal(
			await cli("eval", "document.querySelector('#edit42').dataset.clicked"),
			"1",
		);
		assert.equal(
			await cli(
				"eval",
				"Boolean(document.querySelector('#edit83').dataset.clicked)",
			),
			"false",
		);

		const limited = await read(
			"-s",
			"#region",
			"-i",
			"--regex",
			"^Edit$",
			"--max-results",
			"1",
		);
		assert.deepEqual(limited.search, { total: 2, shown: 1, truncated: true });
		const hit = byName(limited.nodes, "Edit");
		assert.ok(hit.ref && hit.matchPath?.length);
		assert.match(hit.hint ?? "", /Order 83/);
		assert.equal(limited.nodes.filter((node: Node) => node.ref).length, 1);
		assert.equal(
			limited.nodes.filter((node: Node) => node.name === "Edit").length,
			1,
		);
		for (const args of [
			["--since"],
			["--since", "s-a", "--since", "s-b"],
			["--delta", "--delta"],
			["--delta", "--since", "s"],
			["--delta", "--text", "one"],
			["--delta", "--regex", "one"],
			["--delta", "extra"],
			["--regex", "("],
			["--regex", "(a+)+"],
			["--text", "x", "--regex", "y"],
			["--max-results", "3"],
			["--text", "x", "--max-results", "0"],
			["--text", "x", "--text", "y"],
			["--regex", "x", "--regex", "y"],
			["--text", "x", "--max-results", "2", "--max-results", "1"],
		]) {
			assert.equal((await fail("snapshot", ...args)).code, "INVALID_ARGUMENTS");
		}
		await cli("--snapshot-id", limited.snapshotId, "title");
		assert.equal(
			await cli(
				"eval",
				"Boolean(document.querySelector('#edit83').dataset.clicked)",
			),
			"false",
		);
		const baseline = await read(
			"-s",
			"#region",
			"-i",
			"--regex",
			"^Edit$",
			"--max-results",
			"1",
		);
		const poll = [
			"-s",
			"#region",
			"-i",
			"--regex",
			"^Edit$",
			"--max-results",
			"1",
			"--since",
			baseline.snapshotId,
		];
		const withoutJson = await command([...scope, "snapshot", ...poll]);
		assert.equal(withoutJson.code, 2);
		assert.match(withoutJson.err, /INVALID_ARGUMENTS/);
		const compactReply = await json("snapshot", ...poll);
		assert.equal(compactReply.kind, "unchanged");
		assert.equal(compactReply.baseSnapshotId, baseline.snapshotId);
		assert.equal(compactReply.baseRevision, baseline.revision);
		assert.equal(compactReply.refsInvalidated, true);
		assert.ok(!("nodes" in compactReply));
		assert.equal(
			(await fail("text", byName(baseline.nodes, "Edit").ref as string)).code,
			"STALE_REF",
		);
		const missed = await read(...poll);
		assert.equal(missed.kind, "full");
		assert.ok(byName(missed.nodes, "Edit").ref);
		const matched = await read("-i", "--text", "oRDeR 83");
		assert.equal(matched.search.total, 1);
		assert.equal((await fail("text", hit.ref)).code, "STALE_REF");
		await cli(
			"--snapshot-id",
			matched.snapshotId,
			"click",
			byName(matched.nodes, "Edit").ref as string,
		);
		assert.equal(
			await cli("eval", "document.querySelector('#edit83').dataset.clicked"),
			"1",
		);
		const noMatch = await read(
			"-u",
			"--regex",
			"password-demo|credit-card-demo|otp-demo|^before$|sensitive-url|token=hidden|sample:password|#secret",
		);
		assert.deepEqual(noMatch.search, { total: 0, shown: 0, truncated: false });
		assert.deepEqual(noMatch.nodes, []);
		assert.equal((await read("--text", "/frames/next")).search.total, 0);
		const destination = await read("-u", "--text", "/frames/next");
		assert.equal(destination.search.total, 1);
		assert.ok(byName(destination.nodes, "Nested destination").ref);
		assert.doesNotMatch(JSON.stringify(destination), /token=hidden|#secret/);
		const interactive = await read("-i");
		byName(interactive.nodes, "Fixture heading");
		assert.ok(
			!interactive.nodes.some((node: Node) => node.name === "Visible prose"),
		);
		assert.equal(
			(await fail("snapshot", "--selector", "#missing")).code,
			"ELEMENT_NOT_FOUND",
		);
		assert.equal(
			(await fail("snapshot", "--selector", "button")).code,
			"AMBIGUOUS_TARGET",
		);
		await cli("--snapshot-id", interactive.snapshotId, "title");
		await fail("click", reorder.ref);
		await cli(
			"click",
			byName(interactive.nodes, "Expand button").ref as string,
		);
		console.log(
			"PASS: missing and ambiguous scopes preserve the snapshot ID and its original nodes",
		);
		await cli("click", "#check");
		await cli("fill", "#region input[aria-label=Ordinary]", "after");
		await cli("select", "#region select", "First", "--by", "label");
		const links = await read("--selector", "#region", "--urls");
		assert.ok(
			!links.nodes.some((node: Node) => node.name === "Background action"),
		);
		assert.equal(
			byName(links.nodes, "Destination").url,
			new URL("/dest", fixture.url).href,
		);
		assert.equal(
			byName(links.nodes, "With credentials").url,
			"https://127.0.0.1/path",
		);
		assert.equal(byName(links.nodes, "No href").url, undefined);
		assert.equal(
			byName(links.nodes, "Nested destination").url,
			new URL("/frames/next", fixture.url).href,
		);
		assert.equal(byName(links.nodes, "Expand button").expanded, true);
		assert.equal(byName(links.nodes, "Checked setting").checked, true);
		assert.equal(byName(links.nodes, "Ordinary").value, "after");
		assert.equal(byName(links.nodes, "First").selected, true);
		assert.doesNotMatch(
			JSON.stringify(links),
			/sensitive-url|token=hidden|sample:password|#secret/,
		);
		const depth = await read("-s", "#region", "-d", "0");
		assert.equal(depth.tree.length, 1);
		assert.equal(depth.tree[0]?.truncated, true);
		assert.equal(depth.nodes.length, 1);
		await fail("click", byName(links.nodes, "Nested action").ref as string);
		const compact = await read("-s", "#region", "-c", "-u");
		byName(compact.nodes, "Visible prose");
		assert.ok(
			!compact.nodes.some((node: Node) => !node.name && node.role === "group"),
		);
		await cli("click", byName(compact.nodes, "Nested action").ref as string);
		await cli("frame", "switch", "child");
		const child = await read("--selector", "#child");
		assert.ok(
			!child.nodes.some((node: Node) => node.name === "Fixture heading"),
		);
		await fail("click", byName(compact.nodes, "Nested action").ref as string);
		await cli("frame", "switch", "--selector", "iframe");
		assert.equal(
			await cli("eval", "document.querySelector('button').dataset.clicked"),
			"1",
		);
		await cli("frame", "main");

		await cli("eval", "document.querySelector('#dialog').showModal()");
		const modal = await read();
		assert.ok(byName(modal.nodes, "Close dialog").ref);
		assert.ok(
			!modal.nodes.some((node: Node) => node.name === "Background action"),
		);
		assert.equal((await read("--text", "Background action")).search.total, 0);
		const backgroundHit = await read(
			"-s",
			"#background",
			"--text",
			"Background action",
		);
		assert.equal(backgroundHit.blockedByModal, true);
		assert.equal(
			byName(backgroundHit.nodes, "Background action").ref,
			undefined,
		);
		const background = await read("--selector", "#background");
		assert.equal(background.blockedByModal, true);
		assert.equal(byName(background.nodes, "Background action").ref, undefined);
		assert.match(
			await cli("snapshot", "--selector", "#background"),
			/blocked by modal/i,
		);
		await fail("click", "#outside");
		const modalAgain = await read("--selector", "#dialog");
		await cli("click", byName(modalAgain.nodes, "Close dialog").ref as string);
		await cli(
			"eval",
			"document.querySelector('#lower').hidden=false;document.querySelector('#top').hidden=false",
		);
		const stacked = await read("--interactive");
		byName(stacked.nodes, "Top action");
		assert.ok(!stacked.nodes.some((node: Node) => node.name === "Low action"));
		await cli(
			"eval",
			"document.querySelector('#top').style.opacity='0';document.querySelector('#lower').hidden=true",
		);
		byName((await read()).nodes, "Background action");

		await read(
			"--selector",
			"#region",
			"--depth",
			"1",
			"--compact",
			"--urls",
			"--interactive",
		);
		// There is no light-DOM modal. The native preflight must still check
		// the driver's shadow-piercing locator before allowing background refs.
		await cli(
			"eval",
			`
			const host=document.createElement('div');
			host.id='shadow-dialog';
			document.body.append(host);
			host.attachShadow({mode:'open'}).innerHTML='<div role="dialog" aria-modal="true" aria-label="Shadow dialog"><button>Shadow action</button></div>';
		`,
		);
		const shadowModal = await read();
		assert.ok(byName(shadowModal.nodes, "Shadow action").ref);
		assert.ok(
			!shadowModal.nodes.some(
				(node: Node) => node.name === "Background action",
			),
		);
		const behindShadow = await read("-s", "#background");
		assert.equal(behindShadow.blockedByModal, true);
		assert.equal(
			byName(behindShadow.nodes, "Background action").ref,
			undefined,
		);
		await cli("eval", "document.getElementById('shadow-dialog').remove()");
		// Force the metadata batch, including a shadow control. A marker in
		// the page's own JS world must not be able to redirect the driver's ref.
		await cli(
			"eval",
			`
			const host = document.querySelector('#region');
			const grid = document.createElement('section');
			grid.id = 'grid';
			host.prepend(grid);
			for (let i = 0; i < 25; ++i) {
				const button = document.createElement('button');
				button.id = 'row-' + i;
				button.textContent = 'Rename';
				button.setAttribute('aria-expanded', 'false');
				button.onclick = () => grid.dataset.clicked = button.id;
				grid.append(button);
			}
			const script = document.createElement('script');
			script.textContent = "for(const el of document.querySelectorAll('#grid button')) el._ariaRef = { ref: 'e1', role: 'button', name: 'Rename' }";
			grid.append(script);
			const child = document.createElement('div');
			grid.append(child);
			child.attachShadow({mode: 'open'}).innerHTML = '<button id="shadow-edit" aria-expanded="false">Rename</button><input aria-label="Shadow field" value="in-shadow"><input autocomplete="one-time-code" aria-label="Shadow code" value="shadow-demo">';
		`,
		);
		const shadow = await read("-s", "#grid", "--regex", "^shadow-edit$");
		assert.equal(shadow.search.total, 1);
		assert.ok(
			shadow.nodes.find(
				(node: Node) => node.hint === "shadow-edit" && node.ref,
			),
		);
		// Observe without a prior full view, then keep using the returned ref.
		const first = (await json("--observe", "wait", "#row-17")).observation
			.snapshot;
		assert.equal(first.kind, "full");
		assert.doesNotMatch(
			JSON.stringify(first),
			/in-shadow|shadow-demo|"value":/,
		);
		const row = flatten(first.nodes).find(
			(node) => node.hint === "row-17",
		)?.ref;
		assert(row);
		const same = (
			await json("--snapshot-id", first.snapshotId, "--observe", "click", row)
		).observation.snapshot;
		assert.equal(same.kind, "unchanged");
		assert.equal(same.baseSnapshotId, first.snapshotId);
		assert.equal(same.nodes, undefined);
		assert.equal(
			(await fail("--snapshot-id", first.snapshotId, "click", "#row-16")).code,
			"STALE_REF",
		);
		const changed = (
			await json(
				"--snapshot-id",
				same.snapshotId,
				"--observe",
				"click",
				"#check",
			)
		).observation.snapshot;
		assert.equal(changed.baseSnapshotId, same.snapshotId);
		assert.equal(changed.kind, "delta");
		assert.equal(changed.nodes, undefined);
		assert.equal(
			await cli("eval", "document.querySelector('#grid').dataset.clicked"),
			"row-17",
		);
		const repeated = await json("snapshot", "--delta");
		assert.equal(repeated.kind, "unchanged");
		assert.equal(repeated.baseSnapshotId, changed.snapshotId);
		assert.equal(repeated.nodes, undefined);
		await cli("--snapshot-id", repeated.snapshotId, "click", "#check");
		const edited = await json("snapshot", "--delta");
		assert.equal(edited.kind, "delta");
		assert.equal(edited.baseSnapshotId, repeated.snapshotId);
		assert.equal(edited.nodes, undefined);
		const grid = await read("--selector", "#grid");
		assert.equal(byName(grid.nodes, "Shadow field").value, "in-shadow");
		assert.equal(byName(grid.nodes, "Shadow code").value, undefined);
		assert.doesNotMatch(JSON.stringify(grid), /shadow-demo/);
		const controls = grid.nodes.filter((node: Node) => node.name === "Rename");
		assert.equal(controls.length, 26);
		for (const [i, node] of controls.entries()) {
			assert.equal(node.hint, i === 25 ? "shadow-edit" : `row-${i}`);
			assert.equal(node.expanded, false);
		}
		await cli(
			"eval",
			"document.querySelector('#grid').prepend(document.querySelector('#row-17'))",
		);
		// Eval retires the snapshot ID, but a moved node keeps its original ref.
		assert.equal(
			(await fail("--snapshot-id", grid.snapshotId, "click", controls[17].ref))
				.code,
			"STALE_REF",
		);
		await cli("click", controls[17].ref);
		assert.equal(
			await cli("eval", "document.querySelector('#grid').dataset.clicked"),
			"row-17",
		);
		await cli(
			"eval",
			"const button = document.querySelector('#row-17'); button.replaceWith(button.cloneNode(true))",
		);
		assert.equal((await fail("click", controls[17].ref)).code, "STALE_REF");
		const replacement = await read();
		const replacementRef = replacement.nodes.find(
			(node: Node) => node.hint === "row-17",
		)?.ref;
		assert(replacementRef && replacementRef !== row);
		assert.equal((await fail("click", row)).code, "STALE_REF");
		// A caller that modifies the driver's own isolated world can make
		// several different nodes claim one ref. Never publish that mapping.
		await cli(
			"eval",
			"for (const el of document.querySelectorAll('#grid button')) el._ariaRef = { ref: 'e1', role: 'button', name: 'Rename' }",
		);
		assert.equal((await fail("snapshot", "-s", "#grid")).code, "STALE_REF");
		await cli("eval", "document.getElementById('grid').remove()");
		for (const args of [
			["--depth", "-1"],
			["--depth", "1.5"],
			["--selector", "button"],
			["--interactive", "-i"],
			["--depth", "2", "-d", "3"],
			["extra"],
			["-f"],
			["--full"],
		])
			await fail("snapshot", ...args);
		assert(
			(await run("--boathook-complete", "bash", "snapshot", "--d"))
				.split("\n")
				.includes("--delta"),
		);
		const schema = JSON.parse(await run("--json", "snapshot", "--help")).data
			.commands[0];
		assert.deepEqual(schema.flags, [
			"-i",
			"--interactive",
			"-s",
			"--selector",
			"-d",
			"--depth",
			"-c",
			"--compact",
			"-u",
			"--urls",
			"--text",
			"--regex",
			"--max-results",
			"--since",
			"--delta",
		]);
		// A compact poll retires the previous refs even inside a batch. Never
		// dispatch the queued write after the rejected click, or replay a write.
		await cli("goto", new URL("/batch", fixture.url).href);
		const batch = async (expectedExit: number, ...rows: string[][]) => {
			const reply = await command(
				["--json", ...scope, "batch"],
				rows.map((row) => JSON.stringify(row)).join("\n"),
			);
			assert.equal(reply.code, expectedExit, JSON.stringify(reply));
			return reply.out.split("\n").map((line) => JSON.parse(line));
		};
		const selection = ["--text", "Save"];
		const old = await read(...selection);
		const rejected = await batch(
			2,
			["snapshot", ...selection, "--since", old.snapshotId],
			[
				"--snapshot-id",
				old.snapshotId,
				"click",
				byName(old.nodes, "Save").ref as string,
			],
			["click", "#save"],
		);
		assert.equal(rejected.length, 2);
		assert.equal(rejected[0].data.kind, "unchanged");
		assert.equal(rejected[0].data.refsInvalidated, true);
		assert.equal(rejected[1].error.code, "STALE_REF");
		assert.equal(rejected[1].data.action.status, "not-started");
		assert.equal(saves, 0);
		const current = await read(...selection);
		const delivered = await batch(
			0,
			[
				"--snapshot-id",
				current.snapshotId,
				"--observe",
				"click",
				byName(current.nodes, "Save").ref as string,
			],
			["network", "requests", "--filter", "/batch-save$", "--method", "POST"],
		);
		assert.deepEqual(
			delivered.map((row) => row.command),
			["click", "network requests"],
		);
		assert.equal(delivered[0].data.action.status, "completed");
		assert.equal(delivered[0].data.observation.status, "completed");
		assert.equal(delivered[1].data.length, 1);
		const [sent] = delivered[1].data;
		assert.equal(sent.status, 204);
		assert(delivered[0].data.observation.network.requestIds.includes(sent.id));
		assert.equal(saves, 1);
		console.log(
			"PASS: batch stops before a stale write and identifies the one successful POST",
		);
		console.log(
			"PASS: snapshot projection, node states, original refs, nested opaque frame, modal",
		);
	} finally {
		fixture.stop(true);
	}
}
