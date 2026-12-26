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
	const page = new URL("/fixture", site.url).href;
	const scope = ["--json", "--session", name];
	const data = async (...args: string[]) =>
		JSON.parse(await run(...scope, ...args)).data;
	try {
		sessions.add(name);
		await run("session", "start", name, "--url", page);
		for (const [values, condition] of [
			[["visible", "#email"], { visible: "#email" }],
			[["not-visible", "#missing"], { notVisible: "#missing" }],
			[["text-contains", "Welcome"], { textContains: "Welcome" }],
			[["text-not-contains", "Goodbye"], { textNotContains: "Goodbye" }],
			[["url-contains", "/fixture"], { urlContains: "/fixture" }],
			[["url-pattern", "fixture$"], { urlPattern: "fixture$" }],
			[
				["element-text", "h1", "Welcome"],
				{ elementText: { selector: "h1", contains: "Welcome" } },
			],
			[
				["element-count", "button", "1"],
				{ elementCount: { selector: "button", count: 1 } },
			],
		] as const) {
			assert.deepEqual(await data("assert", ...values), {
				passed: true,
				condition,
			});
			assert.match(await run("--session", name, "assert", ...values), /PASS/);
		}
		const failed = await command([...scope, "assert", "visible", "#missing"]);
		assert.equal(failed.code, 1);
		const failure = JSON.parse(failed.out);
		assert.equal(failure.command, "assert visible");
		assert.equal(failure.error.code, "COMMAND_FAILED");
		assert.deepEqual(failure.data, {
			passed: false,
			condition: { visible: "#missing" },
		});
		await data("focus", "#email");
		assert.equal((await data("a11y", "headings")).headings[0].text, "Welcome");
		assert.equal((await data("a11y", "coverage")).interactive.total, 2);
		assert.equal((await data("a11y", "tree")).role, "WebArea");
		assert.equal((await data("a11y", "tab-order")).totalFocusable, 2);
		assert.equal(
			(await data("eval", "document.activeElement.id")).text,
			"email",
		);
		assert(
			Array.isArray(
				(await data("a11y", "audit", "main", "--standard", "wcag2aa"))
					.violations,
			),
		);
		for (const args of [
			["a11y"],
			["a11y", "@e1"],
			["a11y", "headings", "--standard", "wcag2aa"],
			["assert", "visible", "h1", "extra"],
		])
			assert.equal((await command([...scope, ...args])).code, 2);
		console.log(
			"PASS: eight assertion conditions and five accessibility views use named CLI inputs and restore focus",
		);
	} finally {
		site.stop(true);
		await run("session", "stop", name);
		await run("session", "remove", name, "--yes");
		sessions.delete(name);
	}
}
