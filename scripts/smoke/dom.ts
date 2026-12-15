import assert from "node:assert/strict";
import { join } from "node:path";
import { flattenSnapshot, type Harness } from "./targets.ts";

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
 <section id="block" style="color:rgb(10,20,30)" data-empty=""><b>Visible</b><span hidden>Hidden</span></section>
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
		assert.deepEqual(await data("get", "attr", "#live", "value"), {
			value: "old",
		});
		assert.deepEqual(await data("get", "attr", "#block", "data-empty"), {
			value: "",
		});
		assert.deepEqual(await data("get", "attr", "#block", "missing"), {
			value: null,
		});
		assert.deepEqual(await data("get", "attr", "#pwd", "value"), {
			value: null,
			redacted: true,
		});
		assert.deepEqual(
			await data("extract", "select", "#pwd,#live,#payment", "--attr", "VALUE"),
			["old", "[redacted]", "[redacted]"],
		);
		assert.deepEqual(await data("get", "attr", "#verification", "value"), {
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
		const secret = flattenSnapshot((await data("snapshot", "-i")).nodes).find(
			(node: { name: string }) => node.name === "Confidential",
		);
		assert.ok(secret?.ref);
		const attributes = await cli("attr", secret.ref);
		assert.match(attributes, /value=\[redacted\]/);
		assert.doesNotMatch(attributes, /fixture-secret/);
		assert.deepEqual(await data("get", "text", "#block"), { text: "Visible" });
		assert.deepEqual(await data("get", "text", "#empty"), { text: "" });
		assert.match(await fail("get", "text", "#absent"), /ELEMENT_NOT_FOUND/);
		assert.deepEqual(await data("get", "html", "#block"), {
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
		assert.equal((await data("element-count", ".item")).count, 2);
		assert.equal((await data("element-count", "#absent")).count, 0);
		assert.deepEqual(await data("extract", "select", ".item"), ["One", "Two"]);
		assert.deepEqual(
			await data("extract", "select", ".item", "--attr", "data-label"),
			["a", "b"],
		);
		assert.match(await fail("get", "text", ".item"), /AMBIGUOUS_TARGET/);
		assert.deepEqual(await data("get", "text", '[data-label="b"]'), {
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
		for (const [key, ...args] of [
			["get", "text"],
			["get", "html"],
			["get", "value"],
			["get", "box"],
			["get", "styles"],
			["get", "attr", "#block"],
			["is", "visible"],
			["is", "checked"],
			["is", "enabled"],
			["highlight"],
		]) {
			if (!key) throw new Error("missing command");
			await fail(key, ...args);
			await fail(key, ...args, "#live", "extra", "surplus");
		}
		const flow = join(scratch, "dom.json");
		const reads = [
			["get text", "#block"],
			["get html", "#block"],
			["get attr", "#block", { name: "missing" }],
			["get styles", "#inherited", { property: "color" }],
			["get box", "#mark"],
			["is enabled", "#disabled"],
			["is visible", "#mark"],
			["is checked", "#check"],
		] as const;
		await cli(
			"eval",
			`document.body.insertAdjacentHTML('beforeend','<input type="checkbox" id="check" checked>')`,
		);
		await Bun.write(
			flow,
			JSON.stringify({
				steps: reads.map(([command, selector, extra]) => ({
					command,
					input: { selector, ...extra },
				})),
			}),
		);
		const steps = (await data("flow", "run", flow)).steps;
		for (const [i, [cmd, sel, extra]] of reads.entries())
			assert.deepEqual(
				steps[i].response.data,
				await data(...cmd.split(" "), sel, ...Object.values(extra ?? {})),
			);
		console.log(
			"PASS: get text/html/attr/styles/box, open shadow extraction, counts and is booleans with equivalent Flow reads",
		);
		const outline = `[...document.querySelectorAll('#mark,#other')].map(el=>[getComputedStyle(el).outline,el.getAnimations().length])`;
		const before = await data("eval", outline);
		const refMark = flattenSnapshot((await data("snapshot", "-i")).nodes).find(
			(n: { name: string }) => n.name === "Mark",
		).ref;
		await cli("highlight", refMark);
		const marked = await data("eval", outline);
		assert.equal(marked[0][1], 1);
		assert.deepEqual(marked[1], before[1]);
		await cli("click", "#mark");
		assert.equal(
			await cli("eval", "document.querySelector('#mark').dataset.hit"),
			"yes",
		);
		await cli(
			"eval",
			"Promise.all(document.querySelector('#mark').getAnimations().map(a=>a.finished)).then(()=>true)",
		);
		assert.deepEqual(await data("eval", outline), before);
		assert.match(await fail("highlight", ".item"), /AMBIGUOUS_TARGET/);
		console.log(
			"PASS: selected highlight allows clicks, leaves siblings and DOM unmodified and releases after playback",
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
		const ref = flattenSnapshot(snapshot.nodes).find(
			(n: { name: string }) => n.name === "Field",
		).ref;
		assert.equal(await cli("get", "value", ref), "child");
		assert.equal(await cli("get", "attr", ref, "value"), "child");
		assert.match(await cli("attr", ref), /aria-label=Field/);
		await fail("attr", ref, "value");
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
