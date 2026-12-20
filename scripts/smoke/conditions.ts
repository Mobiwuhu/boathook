import assert from "node:assert/strict";
import { join } from "node:path";
import type { Harness } from "./targets.ts";

export async function checkConditions({
	run,
	command,
	sessions,
	scratch,
}: Harness) {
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
	const config = {
		session: { startUrl: page },
		permissions: {
			edit: {
				page,
				granted: { visible: "#email" },
				denied: { notVisible: "#email" },
			},
		},
	};
	const scope = ["--json", "--session", name];
	const data = async (...args: string[]) =>
		JSON.parse(await run(...scope, ...args)).data;
	try {
		sessions.add(name);
		const configPath = join(scratch, "conditions.json");
		await Bun.write(configPath, JSON.stringify(config));
		await run("session", "start", name, "--config", configPath);
		const conditions: [string, string[], Record<string, string>][] = [
			["visible", ["#email"], { selector: "#email" }],
			["not-visible", ["#missing"], { selector: "#missing" }],
			["text-contains", ["Welcome"], { text: "Welcome" }],
			["text-not-contains", ["Goodbye"], { text: "Goodbye" }],
			["url-contains", ["/fixture"], { substring: "/fixture" }],
			["url-pattern", ["fixture$"], { pattern: "fixture$" }],
			["element-text", ["h1", "Welcome"], { selector: "h1", text: "Welcome" }],
			["element-count", ["button", "1"], { selector: "button", count: "1" }],
			[
				"permission",
				["edit", "granted"],
				{ name: "edit", direction: "granted" },
			],
		];
		const steps = conditions.map(([kind, , input]) => ({
			command: `assert ${kind}`,
			input,
		}));
		for (const [kind, values] of conditions)
			assert.match(
				JSON.stringify(await data("assert", kind, ...values)),
				/PASS/,
			);
		await data("focus", "#email");
		const views = ["audit", "coverage", "headings", "tree", "tab-order"];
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
		const flow = join(scratch, "conditions.json");
		await Bun.write(
			flow,
			JSON.stringify({
				steps: [
					...steps,
					...views.map((kind) => ({ command: `a11y ${kind}` })),
				],
			}),
		);
		const result = await data("flow", "run", flow);
		assert.equal(result.steps.length, steps.length + views.length);
		assert(result.steps.every((step: { passed: boolean }) => step.passed));
		for (const args of [
			["a11y"],
			["a11y", "@e1"],
			["a11y", "headings", "--standard", "wcag2aa"],
			["assert", "visible", "h1", "extra"],
		])
			assert.equal((await command([...scope, ...args])).code, 2);
		console.log(
			"PASS: nine assertion conditions and five accessibility views use named CLI and Flow inputs and restore focus",
		);
	} finally {
		site.stop(true);
		await run("session", "stop", name);
		await run("session", "remove", name, "--yes");
		sessions.delete(name);
	}
}
