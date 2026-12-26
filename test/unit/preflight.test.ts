import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commandOperands } from "../../packages/core/src/commands/call.ts";
import { selectBuiltinCommand } from "../../packages/core/src/commands/catalog.ts";
import { prepareCli } from "../support/commands.ts";

function prepare(cmd: string, args: string[]) {
	const match = selectBuiltinCommand(cmd, args);
	if (match?.failure) return match.failure;
	if (!match?.definition)
		throw new Error(`Unknown command ${cmd} ${args.join(" ")}`);
	return prepareCli(
		match.definition,
		[cmd, ...match.prefix].join(" "),
		match.args,
	);
}

test("invalid output directories fail before an annotated screenshot can replace refs", async () => {
	const dir = await mkdtemp(join(tmpdir(), "boathook-output-"));
	try {
		const path = join(dir, "out.png");
		await Bun.write(join(path, "fixture"), "keep");
		for (const [cmd, args] of [
			["screenshot", ["take", "--annotate", "--out", path]],
			["diff", ["screenshot", "--baseline", "baseline.png", "--output", path]],
		] as const) {
			expect(prepare(cmd, [...args])).toMatchObject({
				ok: false,
				code: "INVALID_ARGUMENTS",
			});
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test.each(
	[
		["network", "requests", "--clear", "--status", "200"],
		["network", "frames"],
		["network", "frames", "id", "surplus"],
		["network", "frames", "id", "--direction", "in"],
		["network", "frames", "id", "--content", "binary"],
		["intercept", "add", "api", "--method", "GET POST", "--abort"],
		["intercept", "add", "api", "--method", "GET,POST", "--abort"],
		["intercept", "add", "api"],
		["intercept", "add", "api", "--method", "POST"],
		["intercept", "add", "api", "--type", "fetch"],
		["intercept", "add", "api", "--content-type", "text/plain"],
		["intercept", "add", "ws://example.test/ws", "--abort"],
		["intercept", "add", "wss://**", "--handler", "mock.ts"],
		["intercept", "add", "api", "--passthrough"],
		["intercept", "add", "api", "--type", "fetch", "--passthrough"],
		...[
			["--abort"],
			["--handler", "socket.ts"],
			["--status", "200"],
			["--allow-origin", "https://example.test"],
			["--method", "GET"],
			["--body", ""],
			["--content-type", "text/plain"],
		].map((flags) => [
			"intercept",
			"add",
			"**/ws",
			"--type",
			"websocket",
			"--passthrough",
			...flags,
		]),
		["intercept", "add", "api", "--handler", "wrong.txt"],
		["intercept", "add", "api", "--handler", "handler.ts", "--body", ""],
		["intercept", "add", "api", "--handler", "handler.ts", "--abort"],
		["intercept", "add", "api", "--type", "websocket"],
		["intercept", "add", "api", "--abort", "--type", "websocket,fetch"],
		[
			"intercept",
			"add",
			"api",
			"--type",
			"websocket",
			"--method",
			"GET",
			"--abort",
		],
		[
			"intercept",
			"add",
			"api",
			"--type",
			"websocket",
			"--handler",
			"mock.js",
			"--allow-origin",
			"https://example.test",
		],
		["network", "requests", "--status", "499-400"],
		["network", "requests", "--type", "xhr,invalid"],
		["network", "requests", "--method", "GET POST"],
		["scroll", "top", "1"],
		["scroll", "bottom", "0"],
		["screenshot", "take", "--out", "unsupported.webp"],
		["diff", "screenshot", "--baseline", "a.png", "--output", "a.png"],
		["diff", "screenshot", "--baseline", "a.png", "--output", "a.jpg"],
		["frame", "switch"],
		["frame", "switch", "0", "--selector", "iframe"],
		["frame", "switch", "--selector", " "],
		["intercept", "add", "**/api", "--abort", "--body", ""],
		["intercept", "add", "**/api", "--status", "600"],
		[
			"intercept",
			"add",
			"**/api",
			"--status",
			"200",
			"--content-type",
			"other",
		],
		[
			"intercept",
			"add",
			"**/api",
			"--body",
			"",
			"--allow-origin",
			"https://*.fixture.test",
		],
		["intercept", "add", "**/api/{a,b", "--abort"],
		["intercept", "remove", ""],
		["storage", "local", "set", "k", "v"],
		["storage", "local", "clear", "--origin", "https://fixture.test/path/.."],
		["storage", "session", "set", "k", "v", "--origin", "file:///"],
		["cookies", "clear", "--url", "https://user@fixture.test/"],
		[
			"cookies",
			"clear",
			"--url",
			"https://fixture.test/",
			"--path",
			"relative",
		],
		["cookies", "set", "x=y", "v", "--url", "https://fixture.test/"],
		["cookies", "set", "x", "v;", "--url", "https://fixture.test/"],
		[
			"cookies",
			"set",
			"x",
			"v",
			"--url",
			"https://fixture.test/",
			"--expires",
			"1",
		],
		["clipboard", "paste", "--origin", "https://fixture.test/"],
		["clipboard", "copy", "--system"],
		["clipboard", "write", "hello", "--system", "--origin", "file:///"],
		[
			"clipboard",
			"read",
			"--system",
			"--origin",
			"https://fixture.test/#fragment",
		],
	].map(([cmd, ...args]) => [cmd as string, args] as const),
)("rejects invalid %s operands during preparation", (cmd, args) => {
	expect(prepare(cmd, args)).toMatchObject({
		ok: false,
		code: "INVALID_ARGUMENTS",
		exitCode: 2,
	});
});

test("prepares valid named targets and filters and rejects conflicts", () => {
	const cases: Parameters<typeof commandOperands>[0][] = [
		{ command: "frame switch", input: { selector: "#frame" } },
		{ command: "frame switch", input: { target: "0" } },
		{
			command: "intercept add",
			input: {
				pattern: "**/{a,b}",
				status: "201",
				allowOrigin: "https://fixture.test",
				contentType: "text/plain; charset=utf-8",
				body: "",
			},
		},
		{
			command: "intercept add",
			input: { pattern: "**/api", abort: true, type: "fetch" },
		},
		{ command: "intercept add", input: { pattern: "**/save", body: "" } },
		{ command: "intercept add", input: { pattern: "**/save", status: "204" } },
		{
			command: "intercept add",
			input: { pattern: "wss://**", type: "websocket", passthrough: true },
		},
		{
			command: "network requests",
			input: { type: "XHR, fetch", method: "m-search", status: "4xx" },
		},
		{
			command: "storage session set",
			input: { key: "", value: "", origin: "http://[::1]:8080/" },
		},
		{
			command: "cookies set",
			input: { name: "fixture", value: "", url: "HTTPS://Fixture.test:443/" },
		},
		{
			command: "clipboard read",
			input: { system: true, origin: "http://[::1]:8080/" },
		},
	];
	for (const call of cases) {
		const { cmd, args, fields } = commandOperands(call);
		expect(
			selectBuiltinCommand(cmd, args)?.definition?.prepare(
				call.command,
				fields,
			),
		).toMatchObject({ ok: true });
	}
	const conflict = commandOperands({
		command: "frame switch",
		input: { target: "0", selector: "#frame" },
	});
	expect(
		selectBuiltinCommand(conflict.cmd, conflict.args)?.definition?.prepare(
			"frame switch",
			conflict.fields,
		),
	).toMatchObject({
		ok: false,
		code: "INVALID_ARGUMENTS",
	});
});

test("rejects incomplete extraction requests before using a tab", () => {
	for (const [command, ...args] of [
		["extract", "table"],
		["extract", "select", ""],
		["extract", "links", "--filter", "["],
	] as const)
		expect(prepare(command, args)).toMatchObject({
			ok: false,
			code: "INVALID_ARGUMENTS",
		});
});

test("validates page diagnostics before browser admission", () => {
	for (const [command, ...args] of [
		["a11y", "unknown"],
		["a11y", "audit", "--standard", "unrecognized"],
		["a11y", "audit", "--standard"],
		["a11y", "audit", "--exclude"],
		["a11y", "audit", "--include"],
		["a11y", "headings", "--standard", "wcag2aa"],
		["crawl", "https://example.test/", "--robots"],
		["crawl", "https://example.test/", "--max-pages", "0"],
		["crawl", "https://example.test/", "--same-origin", "--allow-external"],
		["a11y", "audit", "@e1", "--include", "main"],
		["responsive", "--breakpoints", "320x200,invalid"],
		["responsive", "--breakpoints", "0x400"],
		["perf", "--budget", "lcp=5000ms"],
		["seo", "not-a-url"],
		["seo", "file:///tmp/example"],
		["seo", "https://user@fixture.test/"],
		["seo", "--check", "images,unknown"],
	] as const)
		expect(prepare(command, args)).toMatchObject({
			ok: false,
			code: "INVALID_ARGUMENTS",
		});
});

test("assert-ai validates prompts and model settings before browser admission", () => {
	for (const args of [
		[],
		["   "],
		["goal", "--verbose"],
		["goal", "--provider", "unknown"],
		["goal", "--provider", "anthropic", "--base-url", "https://example.com"],
		["goal", "--model", "first", "--model", "second"],
	])
		expect(prepare("assert-ai", args)).toMatchObject({
			ok: false,
			code: "INVALID_ARGUMENTS",
		});
	expect(
		prepare("assert-ai", [
			"login",
			"visible",
			"--base-url",
			"http://localhost:65531",
			"--model",
			"fixture",
		]).ok,
	).toBe(true);
});
