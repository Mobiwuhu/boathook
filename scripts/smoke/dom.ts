import assert from "node:assert/strict";
import { join } from "node:path";
import { type Harness, snapshotRefs } from "./targets.ts";

export async function checkDom({ run, command, sessions, scratch }: Harness) {
	const name = "dom-read";
	const scope = ["--session", name];
	const cli = (...args: string[]) => run(...scope, ...args);
	const data = async (...args: string[]) =>
		JSON.parse(await run("--json", ...scope, ...args)).data;
	const fail = async (...args: string[]) => {
		const res = await command(["--json", ...scope, ...args]);
		assert.notEqual(res.code, 0, JSON.stringify(args));
		return res.out + res.err;
	};
	const site = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(req) {
			return new Response(
				new URL(req.url).pathname === "/child"
					? '<input id="live" aria-label="Field" value="child"><iframe id="nested" style="position:absolute;left:40px;top:60px;border:0" srcdoc="<button style=&quot;position:absolute;left:10px;top:20px;width:80px;height:32px&quot;>Deep</button>"></iframe>'
					: `<!doctype html><body>
 <input id="live" aria-label="Field" value="old"><textarea id="note"></textarea>
 <select id="list"><option value="v">Display</option></select>
 <label id="verify-label">One-time verification code</label><input id="verification" aria-labelledby="verify-label" value="fixture-demo"><input id="pwd" aria-label="Confidential" type="password" value="fixture-secret"><input id="otp" autocomplete="one-time-code" value="fixture-otp">
 <input id="payment" autocomplete="section-a cc-number" value="fixture-payment"><input id="file" type="file"><input id="hidden" type="hidden" value="fixture-hidden">
 <section id="block" style="color:rgb(10,20,30);--accent:tomato" data-empty=""><b>Visible</b><span hidden>Hidden</span></section>
 <span id="empty"></span><div style="color:rgb(5,6,7)"><span id="inherited">I</span></div>
 <fieldset disabled><button id="disabled">Disabled</button></fieldset><input type="checkbox" id="choice">
 <button id="mark" onclick="this.dataset.hit='yes'">Mark</button><button id="other">Other</button>
 <div id="host"></div><script>document.getElementById('host').attachShadow({mode:'open'}).innerHTML='<span class="item" data-label="a">One</span><span class="item" data-label="b">Two</span>'</script>
 <iframe id="frame" style="position:absolute;left:300px;top:250px;border:0;width:470px;height:320px" src="/child"></iframe>`,
				{ headers: { "Content-Type": "text/html; charset=utf-8" } },
			);
		},
	});
	sessions.add(name);
	try {
		await run("session", "start", name, "--url", site.url.href);
		await cli("fill", "#live", "new");
		assert.equal(await cli("get", "value", "#live"), "new");
		assert.equal(
			await cli(
				"eval",
				`document.querySelector('#live').getAttribute('value')`,
			),
			"old",
		);
		assert.deepEqual(await data("get", "value", "#note"), { value: "" });
		assert.deepEqual(await data("get", "value", "#list"), { value: "v" });
		for (const selector of [
			"#pwd",
			"#otp",
			"#payment",
			"#file",
			"#hidden",
			"#verification",
		]) {
			assert.deepEqual(await data("get", "value", selector), {
				value: null,
				redacted: true,
			});
			assert.equal(await cli("get", "value", selector), "[redacted]");
		}
		for (const args of [
			[],
			["value"],
			["value", ""],
			["value", "#live", "extra"],
			["value", "#live", "--bogus"],
		])
			await fail("get", ...args);
		assert.match(await fail("get", "value", "#missing"), /ELEMENT_NOT_FOUND/);
		assert.match(await fail("get", "value", "input"), /AMBIGUOUS_TARGET/);
		assert.match(
			await fail("get", "value", "body"),
			/input, textarea or select/,
		);
		assert.deepEqual(await data("attr", "#live", "value"), {
			value: "old",
		});
		assert.deepEqual(await data("attr", "#block", "data-empty"), {
			value: "",
		});
		assert.deepEqual(await data("attr", "#block", "missing"), {
			value: null,
		});
		assert.deepEqual(await data("attr", "#pwd", "value"), {
			value: null,
			redacted: true,
		});
		assert.deepEqual(
			await data("extract", "select", "#pwd,#live,#payment", "--attr", "VALUE"),
			["old", "[redacted]", "[redacted]"],
		);
		assert.deepEqual(await data("attr", "#verification", "value"), {
			value: null,
			redacted: true,
		});
		assert.deepEqual(
			await data("extract", "select", "#verification", "--attr", "value"),
			["[redacted]"],
		);
		assert.doesNotMatch(
			await cli("snapshot"),
			/fixture-(demo|otp|secret|payment|hidden)/,
		);
		const secret = snapshotRefs((await data("snapshot", "-i")).nodes).find(
			(node: { name: string }) => node.name === "Confidential",
		);
		assert.ok(secret?.ref);
		const attributes = await cli("attr", secret.ref);
		assert.match(attributes, /value=\[redacted\]/);
		assert.doesNotMatch(attributes, /fixture-secret/);
		assert.deepEqual(await data("text", "#block"), { text: "Visible" });
		assert.deepEqual(await data("text", "#empty"), { text: "" });
		assert.match(await fail("text", "#absent"), /ELEMENT_NOT_FOUND/);
		assert.deepEqual(await data("html", "#block", "--inner"), {
			html: '<b>Visible</b><span hidden="">Hidden</span>',
		});
		assert.match(await cli("html", "#block"), /^<section/);
		assert.deepEqual(
			(await data("get", "styles", "#inherited", "color")).styles,
			{ color: "rgb(5, 6, 7)" },
		);
		await cli("eval", "document.querySelector('#inherited').style.color='red'");
		assert.equal(
			(await data("get", "styles", "#inherited")).styles.color,
			"rgb(255, 0, 0)",
		);
		for (const args of [["--accent"], ["--", "--accent"]])
			assert.deepEqual(
				(await data("get", "styles", "#block", ...args)).styles,
				{ "--accent": "tomato" },
			);
		assert.equal((await data("element-count", ".item")).count, 2);
		assert.equal((await data("element-count", "#absent")).count, 0);
		assert.deepEqual(await data("extract", "select", ".item"), ["One", "Two"]);
		assert.deepEqual(
			await data("extract", "select", ".item", "--attr", "data-label"),
			["a", "b"],
		);
		assert.match(await fail("text", ".item"), /AMBIGUOUS_TARGET/);
		// One hidden match must not mask the visible one in a negative check.
		await cli(
			"eval",
			"document.body.insertAdjacentHTML('beforeend','<button class=dup hidden>Delete</button><button class=dup>Delete</button>')",
		);
		for (const args of [
			["assert", "not-visible", ".dup"],
			["wait", ".dup", "--state", "hidden"],
			["wait", ".dup", "--state", "visible"],
		])
			assert.match(await fail(...args), /strict mode violation/);
		assert.match(await fail("is", "visible", ".dup"), /AMBIGUOUS_TARGET/);
		const branch = join(scratch, "ambiguous.json");
		await Bun.write(
			branch,
			JSON.stringify({
				steps: [
					{
						if: {
							condition: { elementNotVisible: ".dup" },
							// biome-ignore lint/suspicious/noThenProperty: Flow branch.
							then: [{ command: "click", input: { selector: "#mark" } }],
						},
					},
				],
			}),
		);
		assert.match(await fail("flow", "run", branch), /strict mode violation/);
		assert.equal(
			await cli(
				"eval",
				"document.querySelector('#mark').hasAttribute('data-hit')",
			),
			"false",
		);
		await cli("eval", "document.querySelector('.dup').hidden=false");
		assert.match(
			await fail("find", "text", "Delete", "click"),
			/strict mode violation/,
		);
		await cli(
			"eval",
			"document.querySelectorAll('.dup').forEach(node=>node.remove())",
		);
		assert.deepEqual(await data("text", '[data-label="b"]'), {
			text: "Two",
		});
		for (const [cmd, selector, result] of [
			["enabled", "#disabled", false],
			["enabled", "#choice", true],
			["checked", "#choice", false],
			["visible", "#block", true],
			["visible", "#hidden", false],
		] as const) {
			assert.deepEqual(await data("is", cmd, selector), { [cmd]: result });
		}
		await cli("click", "#choice");
		assert.equal(await cli("is", "checked", "#choice"), "true");
		await cli("eval", "document.querySelector('#choice').remove()");
		assert.match(await fail("is", "visible", "#choice"), /ELEMENT_NOT_FOUND/);
		for (const cmd of ["visible", "enabled", "checked"]) {
			await fail("is", cmd, "[");
			assert.match(await fail("is", cmd, ".item"), /AMBIGUOUS_TARGET/);
		}
		assert.match(await cli("text"), /Visible/);
		assert.match(await cli("html"), /^<html>/);
		assert.match((await data("html", "--inner")).html, /^<head>/);
		assert.match(await cli("attr", "#block"), /data-empty=/);
		assert.match(await fail("attr", ".item"), /AMBIGUOUS_TARGET/);
		assert.match(await fail("html", ".item", "--inner"), /AMBIGUOUS_TARGET/);
		for (const args of [
			["get", "value"],
			["get", "box"],
			["get", "styles"],
			["is", "visible"],
			["is", "checked"],
			["is", "enabled"],
			["attr"],
			["attr", "#block", "id", "surplus"],
			["text", "#block", "surplus"],
			["html", "#block", "surplus"],
			["html", "#block", "--inner", "--inner"],
		])
			assert.match(await fail(...args), /INVALID_ARGUMENTS/);
		const flow = join(scratch, "dom.json");
		const reads = [
			{ command: "text", input: { target: "#block" }, argv: ["#block"] },
			{ command: "text", input: {}, argv: [] },
			{ command: "html", input: {}, argv: [] },
			{ command: "html", input: { target: "#block" }, argv: ["#block"] },
			{
				command: "html",
				input: { target: "#block", inner: true },
				argv: ["#block", "--inner"],
			},
			{ command: "attr", input: { target: "#block" }, argv: ["#block"] },
			{
				command: "attr",
				input: { target: "#block", attribute: "missing" },
				argv: ["#block", "missing"],
			},
			{
				command: "get styles",
				input: { selector: "#inherited", property: "color" },
				argv: ["#inherited", "color"],
			},
			{
				command: "get styles",
				input: { selector: "#block", property: "--accent" },
				argv: ["#block", "--accent"],
			},
			{ command: "get box", input: { selector: "#mark" }, argv: ["#mark"] },
			{
				command: "is enabled",
				input: { selector: "#disabled" },
				argv: ["#disabled"],
			},
			{ command: "is visible", input: { selector: "#mark" }, argv: ["#mark"] },
			{
				command: "is checked",
				input: { selector: "#check" },
				argv: ["#check"],
			},
		];
		await cli(
			"eval",
			`document.body.insertAdjacentHTML('beforeend','<input type="checkbox" id="check" checked>')`,
		);
		await Bun.write(
			flow,
			JSON.stringify({
				steps: reads.map(({ command, input }) => ({ command, input })),
			}),
		);
		const steps = (await data("flow", "run", flow)).steps;
		for (const [i, { command, argv }] of reads.entries()) {
			const response = steps[i].response;
			assert.deepEqual(
				response.format === "json" ? response.data : { text: response.data },
				await data(...command.split(" "), ...argv),
			);
		}
		console.log(
			"PASS: text, html, attr, get styles and box, shadow extraction and element state with equivalent Flow reads",
		);
		await cli("frame", "switch", "--selector", "#frame");
		await cli("frame", "switch", "--selector", "#nested");
		assert.deepEqual(await data("get", "box", "button"), {
			x: 350,
			y: 330,
			width: 80,
			height: 32,
			frame: 2,
			space: "main-viewport",
			unit: "css-px",
			dpr: 1,
		});
		await cli("frame", "main");
		await cli("frame", "switch", "--selector", "#frame");
		const snapshot = await data("snapshot", "-i");
		const ref = snapshotRefs(snapshot.nodes).find(
			(n: { name: string }) => n.name === "Field",
		).ref;
		assert.equal(await cli("get", "value", ref), "child");
		assert.equal(await cli("attr", ref, "value"), "child");
		assert.match(await cli("attr", ref), /aria-label=Field/);
		const path = join(scratch, "read.json");
		await Bun.write(
			path,
			JSON.stringify({
				steps: [{ command: "get value", input: { selector: ref } }],
			}),
		);
		assert.deepEqual((await data("flow", "run", path)).steps[0].response.data, {
			value: "child",
		});
		await cli(
			"eval",
			`document.querySelector('#live').replaceWith(document.createElement('input'))`,
		);
		assert.match(await fail("get", "value", ref), /STALE_REF|stale/i);
		assert.match(await fail("attr", ref), /STALE_REF|stale/i);
		await cli("frame", "main");
		assert.equal(await cli("get", "value", "#live"), "new");
		console.log(
			"PASS: get value reads current controls, masks private fields and respects frame, original ref, Flow and validation",
		);
	} finally {
		site.stop(true);
		await run("session", "stop", name);
		await run("session", "remove", name, "--yes");
		sessions.delete(name);
	}
}
