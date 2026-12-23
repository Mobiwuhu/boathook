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
		for (const values of [
			["visible", "#email"],
			["not-visible", "#missing"],
			["text-contains", "Welcome"],
			["text-not-contains", "Goodbye"],
			["url-contains", "/fixture"],
			["url-pattern", "fixture$"],
			["element-text", "h1", "Welcome"],
			["element-count", "button", "1"],
			["permission", "edit", "granted"],
		])
			assert.match(JSON.stringify(await data("assert", ...values)), /PASS/);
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
			"PASS: nine assertion conditions and five accessibility views use named CLI inputs and restore focus",
		);
	} finally {
		site.stop(true);
		await run("session", "stop", name);
		await run("session", "remove", name, "--yes");
		sessions.delete(name);
	}
}
