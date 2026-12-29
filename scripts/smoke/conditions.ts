import assert from "node:assert/strict";
import type { Harness } from "./targets.ts";

export async function checkConditions({ run, command, sessions }: Harness) {
	const name = "conditions";
	const site = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch() {
			return new Response(
				'<!doctype html><html lang="en"><title>Fixture</title><main><h1>Welcome</h1><input aria-label="Email" id="email"><button>Save</button></main></html>',
				{ headers: { "Content-Type": "text/html" } },
			);
		},
	});
	const crossSite = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch() {
			return new Response(
				'<!doctype html><html lang="en"><title>Cross</title><main><h1>Cross</h1><button id="cross-frame-button"></button></main></html>',
				{ headers: { "Content-Type": "text/html" } },
			);
		},
	});
	const page = new URL("/fixture", site.url).href;
	const scope = ["--json", "--session", name];
	const data = async (...args: string[]) =>
		JSON.parse(await run(...scope, ...args)).data;
	try {
		sessions.add(name);
		await run("session", "start", name, "--url", page);
		for (const [values, fields] of [
			[
				["visible", "#email"],
				{ selector: "#email", expected: true, actual: true },
			],
			[
				["not-visible", "#missing"],
				{ selector: "#missing", expected: false, actual: false },
			],
			[
				["text-contains", "Welcome"],
				{ text: "Welcome", expected: true, actual: true },
			],
			[
				["text-not-contains", "Goodbye"],
				{ text: "Goodbye", expected: false, actual: false },
			],
			[["url-contains", "/fixture"], { expected: "/fixture", actual: page }],
			[["url-pattern", "fixture$"], { expected: "fixture$", actual: page }],
			[
				["element-text", "h1", "Welcome"],
				{ selector: "h1", expected: "Welcome", actual: "Welcome" },
			],
			[
				["element-count", "button", "1"],
				{ selector: "button", expected: 1, actual: 1 },
			],
		] as const) {
			assert.deepEqual(await data("assert", ...values), {
				passed: true,
				...fields,
			});
			assert.match(await run("--session", name, "assert", ...values), /PASS/);
		}
		for (const [values, fields, reason = "MISMATCH"] of [
			[
				["visible", "#missing"],
				{ selector: "#missing", expected: true, actual: false },
			],
			[
				["not-visible", "#email"],
				{ selector: "#email", expected: false, actual: true },
			],
			[
				["text-contains", " Hello\n🙂 "],
				{ text: " Hello\n🙂 ", expected: true, actual: false },
			],
			[
				["text-not-contains", "Welcome"],
				{ text: "Welcome", expected: false, actual: true },
			],
			[["url-contains", "/other"], { expected: "/other", actual: page }],
			[["url-pattern", "other$"], { expected: "other$", actual: page }],
			[
				["element-text", "h1", "Goodbye"],
				{ selector: "h1", expected: "Goodbye", actual: "Welcome" },
			],
			[
				["element-count", "button", "2"],
				{ selector: "button", expected: 2, actual: 1 },
			],
			[
				["not-visible", "@e99"],
				{ selector: "@e99", expected: false, actual: null },
				"STALE_REF",
			],
		] as const) {
			const failed = await command([...scope, "assert", ...values]);
			assert.equal(failed.code, 1);
			const failure = JSON.parse(failed.out);
			assert.equal(failure.ok, false);
			assert.equal(failure.command, `assert ${values[0]}`);
			assert.equal(failure.error.code, "COMMAND_FAILED");
			assert.equal(failure.error.details.reason, reason);
			assert.deepEqual(failure.data, { passed: false, ...fields });
		}
		const plain = await command([
			"--session",
			name,
			"assert",
			"element-count",
			"button",
			"2",
		]);
		assert.equal(plain.code, 1);
		assert.match(plain.err, /FAIL: element-count "button" 2/);
		assert.match(plain.err, /count is 1, expected 2/);
		await data("focus", "#email");
		await data(
			"eval",
			`document.querySelector("main").insertAdjacentHTML("beforeend", '<button id="audit-button"></button><img id="audit-image" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAAAAAAALAAAAAABAAEAAAIBRAA7"><input id="audit-input"><p id="audit-contrast" style="color:#aaa;background:white">Low contrast</p><p id="audit-review" style="color:#aaa;background-image:linear-gradient(white,#ddd)">Review contrast</p>'); true`,
		);
		const audit = await data("a11y", "audit", "main", "--standard", "wcag2aa");
		for (const [id, target] of [
			["button-name", "#audit-button"],
			["image-alt", "#audit-image"],
			["label", "#audit-input"],
			["color-contrast", "#audit-contrast"],
		] as const) {
			const finding = audit.violations.find(
				(entry: { id: string }) => entry.id === id,
			);
			assert(finding, id);
			assert(
				finding.nodes.some((node: { target: string[] }) =>
					node.target.includes(target),
				),
				target,
			);
		}
		assert(
			audit.incomplete.some(
				(entry: { id: string }) => entry.id === "color-contrast",
			),
		);
		assert.equal(audit.summary.incomplete, audit.incomplete.length);
		assert.deepEqual(audit.coverage, { crossOriginFrames: "not-checked" });
		assert.match(
			await run("--session", name, "a11y", "audit"),
			/manual review/i,
		);
		assert.equal(
			(await data("eval", "document.activeElement.id")).text,
			"email",
		);
		// Different preview sizes must preserve complete Unicode characters.
		const prefix = "x".repeat(79);
		await data(
			"eval",
			`document.querySelector("h1").innerText="x".repeat(79)+"🙂"+"y".repeat(18)+"🙂tail"; true`,
		);
		assert.deepEqual(
			(await data("seo", "--check", "headings")).checks[0].value,
			{ count: 1, text: `${prefix}🙂${"y".repeat(18)}`, truncated: true },
		);
		for (const args of [
			["a11y"],
			["a11y", "@e1"],
			["assert", "visible", "h1", "extra"],
		])
			assert.equal((await command([...scope, ...args])).code, 2);
		await data(
			"eval",
			`(async () => {
			const same = document.createElement("iframe");
			same.title = "Same origin";
			same.srcdoc = '<!doctype html><html lang="en"><title>Same</title><main><h1>Same</h1><button id="same-frame-button"></button></main></html>';
			const cross = document.createElement("iframe");
			cross.title = "Cross origin";
			cross.src = ${JSON.stringify(crossSite.url.href)};
			await Promise.all([same, cross].map(frame => new Promise(resolve => {frame.onload = resolve; document.body.append(frame)})));
			return true;
		})()`,
		);
		const framesAudit = await data("a11y", "audit", "--standard", "wcag2aa");
		const targets = JSON.stringify(framesAudit.violations);
		assert(targets.includes("same-frame-button"));
		assert(!targets.includes("cross-frame-button"));
		assert.deepEqual(framesAudit.coverage, {
			crossOriginFrames: "not-checked",
		});
		const [first] = await data("tab", "list");
		await run("--session", name, "tab", "new", page);
		const [, second] = await data("tab", "list");
		const auditTab = async (tabId: string) =>
			JSON.parse(await run(...scope, "--tab", tabId, "a11y", "audit", "main"))
				.data;
		const firstAudit = await auditTab(first.tabId);
		const secondAudit = await auditTab(second.tabId);
		assert(
			firstAudit.violations.some(
				(rule: { id: string }) => rule.id === "image-alt",
			),
		);
		assert(
			!secondAudit.violations.some(
				(rule: { id: string }) => rule.id === "image-alt",
			),
		);
		console.log(
			"PASS: eight assertion conditions and tab-scoped accessibility audit expose violations and manual review",
		);
	} finally {
		crossSite.stop(true);
		site.stop(true);
		await run("session", "stop", name);
		await run("session", "remove", name, "--yes");
		sessions.delete(name);
	}
}
