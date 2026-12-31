// Usage: bun run test:integration
// Build with bun run build in that repository first.
// Set BOATHOOK_SMOKE_CHROME to use an installed Chromium executable.
import "@boathook/core/storage";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
	cp,
	lstat,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	readlink,
	realpath,
	rename,
	rm,
	symlink,
	utimes,
	writeFile,
} from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import {
	type CommandAttachment,
	PLUGIN_API_VERSION,
} from "@boathook/plugin-sdk";
import {
	describePlugin,
	pluginManifestFile,
} from "@boathook/plugin-sdk/manifest";
import {
	probeTimeoutMs,
	sendPayload,
} from "../../packages/core/src/ipc/client.ts";
import { instanceCommand } from "../../packages/core/src/ipc/protocol.ts";
import {
	inspectProcess,
	instanceArgument,
} from "../../packages/core/src/runtime/process-identity.ts";
import { withTimeout } from "../../packages/core/src/runtime/timeout.ts";
import {
	browserStartTimeoutMs,
	daemonPrepareTimeoutMs,
} from "../../packages/core/src/session/startup.ts";
import { instanceSchema } from "../../packages/core/src/session/store.ts";
import { storage } from "../../packages/core/src/storage/index.ts";
import { holdWriter } from "../../test/support/hold-writer.ts";
import { seedEndpoint, setSettings } from "../../test/support/records.ts";
import { checkClipboard } from "./clipboard.ts";
import { checkConditions } from "./conditions.ts";
import { checkDialogs } from "./dialogs.ts";
import { checkDiffUrl } from "./diff-url.ts";
import { checkDisplay } from "./display.ts";
import { checkDom } from "./dom.ts";
import { checkDownload } from "./download.ts";
import { checkEnvironment } from "./environment.ts";
import { checkFind } from "./find.ts";
import { checkHolds } from "./holds.ts";
import { checkImagePoints } from "./image-points.ts";
import { checkImages } from "./images.ts";
import { checkInterception } from "./intercept.ts";
import { checkKeyboard } from "./keyboard.ts";
import { checkNavigation } from "./navigation.ts";
import { checkNetworkCommands } from "./network-commands.ts";
import { checkObservations } from "./observations.ts";
import { checkOpenings } from "./openings.ts";
import { checkPinAndDialogs } from "./pin.ts";
import { buildFixtureSdk } from "./plugin-sdk.ts";
import { checkPointer } from "./pointer.ts";
import { checkScroll } from "./scroll.ts";
import { checkSnapshot } from "./snapshot.ts";
import { checkStorage } from "./storage.ts";
import type { Suite } from "./suites.ts";
import { checkTabPolicy } from "./tab-policy.ts";
import { checkPluginFrames, checkTargets, snapshotRefs } from "./targets.ts";
import { checkWait } from "./wait.ts";

const repo = resolve(import.meta.dir, "../..");
const binary = process.env.BOATHOOK_SMOKE_BINARY ?? join(repo, "dist/boathook");
const defaultIdleSeconds = 86_400;
const renamedTemplate = "renamed-template".padEnd(64, "t");
const scratch = await mkdtemp(
	join(process.env.BOATHOOK_SMOKE_TMP ?? "/tmp", "bc-"),
);
const fixtureSdk = join(scratch, "fixture-sdk.mjs");
const sdkImport = JSON.stringify(fixtureSdk);

async function writeConfigFile(json: string): Promise<string> {
	const path = join(scratch, `config-${crypto.randomUUID()}.json`);
	await Bun.write(path, json);
	return path;
}

const sessions = new Set<string>();
const state = join(
	scratch,
	"profiles",
	"session storage with a socket path that is too long for a unix socket",
);
const env = {
	...process.env,
	BOATHOOK_STATE_DIR: state,
	BOATHOOK_LOG_LEVEL: process.env.BOATHOOK_LOG_LEVEL ?? "debug",
	DEBUG: process.env.DEBUG ?? "pw:api,pw:browser",
	BOATHOOK_LOG_FORMAT: "text",
	BOATHOOK_CHROME_EXECUTABLE:
		process.env.BOATHOOK_SMOKE_CHROME ?? process.env.BOATHOOK_CHROME_EXECUTABLE,
	XDG_RUNTIME_DIR: join(scratch, "run"),
	XDG_STATE_HOME: join(scratch, "xdg-state"),
	BOATHOOK_TRUST_PROJECT_CONFIG: "0",
	BOATHOOK_SMOKE_USERNAME: "test-user",
	BOATHOOK_SMOKE_PASSWORD: crypto.randomUUID(),
};
const fixtureHtml = `<!doctype html>
<title>Smoke ready</title>
<button id="run-check" onclick="localStorage.setItem('clicked', 'yes'); document.title='Smoke clicked'">Run check</button>
<button onclick="window.open('/popup', '_blank')">Open popup</button>
<script>
	if (localStorage.clicked) document.title = "Smoke restored";
	if (window.bcContext && window.bcPage) document.title = window.bcContext + "/" + window.bcPage;
	if (window.bcEntry) document.body.dataset.entry = window.bcEntry;
	const style = getComputedStyle(document.body);
	document.body.dataset.display = CSSStyleDeclaration.prototype.getPropertyValue.call(style, "display");
</script>`;
const signInHtml = `<!doctype html>
<title>Smoke sign in</title>
<form action="/signed-in" method="post" autocomplete="off">
	<label>Username <input name="username"></label>
	<label>Password <input name="password" type="password" autocomplete="new-password"></label>
	<button style="display:block;margin-top:150px">Sign in</button>
</form>`;
let delayFirstNavigation = false;
let heldWrites = 0;
let drainResponse: (() => Promise<Response>) | undefined;
const fixture = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	idleTimeout: 30,
	async fetch(request) {
		const { pathname } = new URL(request.url);
		if (pathname === "/held" && request.method === "POST") heldWrites++;
		if (pathname === "/drain" && drainResponse) return drainResponse();
		if (pathname === "/" && delayFirstNavigation) {
			delayFirstNavigation = false;
			await Bun.sleep(17_000);
		}
		const headers = { "Content-Type": "text/html;charset=utf-8" };
		if (pathname === "/slow-crawl")
			return new Response('<a href="/next-page">Next</a>', { headers });
		if (pathname === "/canvas")
			return new Response(
				`<title>Canvas fixture</title><canvas id="diagram" width="16" height="16"></canvas>
				<script>window.canvasNode = document.querySelector('canvas'); window.canvasNode.getContext('2d').fillRect(4, 4, 8, 8)</script>`,
				{ headers },
			);
		if (pathname === "/test-login")
			return new Response(null, {
				status: 303,
				headers: {
					Location: "/account",
					"Set-Cookie": "test_login=yes; HttpOnly; Max-Age=3600; Path=/",
				},
			});
		if (pathname === "/account") {
			const signedIn = request.headers
				.get("cookie")
				?.split("; ")
				.includes("test_login=yes");
			return new Response(
				`<title>${signedIn ? "Signed in" : "Guest"}</title>`,
				{ headers },
			);
		}
		if (pathname === "/signin") return new Response(signInHtml, { headers });
		if (pathname === "/signed-in" && request.method === "POST") {
			const form = await request.formData();
			if (
				form.get("username") !== env.BOATHOOK_SMOKE_USERNAME ||
				form.get("password") !== env.BOATHOOK_SMOKE_PASSWORD
			)
				return new Response("Sign-in failed", { status: 403 });
			return new Response(
				"<title>Smoke signed in</title><main>Signed in</main>",
				{ headers },
			);
		}
		return new Response(fixtureHtml, { headers });
	},
});

async function command(
	args: string[],
	stdin?: string | Uint8Array,
	cwd = scratch,
	envOverrides = {},
) {
	const proc = Bun.spawn([binary, ...args], {
		cwd,
		env: { ...env, ...envOverrides },
		stdin:
			typeof stdin === "string"
				? new TextEncoder().encode(stdin)
				: (stdin ?? "ignore"),
		stdout: "pipe",
		stderr: "pipe",
	});
	const [code, out, err] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	return { code, out: out.trim(), err: err.trim() };
}

async function run(...args: string[]): Promise<string> {
	const result = await command(args);
	assert.equal(result.code, 0, JSON.stringify({ args, ...result }));
	return result.out;
}

async function reportSessionLogs(root: string) {
	const sessionsDirectory = join(root, "sessions");
	const directories = await readdir(sessionsDirectory).catch(() => []);
	for (const directory of directories) {
		const path = join(sessionsDirectory, directory, "daemon.log");
		const log = await readFile(path, "utf8").catch(() => "");
		if (log) console.error(relative(scratch, path), log.slice(-5000));
	}
}

async function complete(shell: string, ...words: string[]) {
	const result = await command(["--boathook-complete", shell, ...words]);
	assert.equal(result.code, 0, result.err);
	assert.equal(result.err, "");
	// Each generated shell script reads one candidate per line.
	return result.out
		.split("\n")
		.map((line) => line.split(/[\0\t]/, 1)[0])
		.join("\n");
}

function storageId(name: string): string {
	return createHash("sha256").update(name).digest("hex").slice(0, 20);
}

function ownerPath(name: string, root = state) {
	return join(root, "sessions", storageId(name), "daemon-instance.json");
}
async function daemonEndpoint(name: string) {
	const endpoint = storage().session(state, storageId(name)).endpoint();
	assert(endpoint);
	assert.deepEqual(await Bun.file(ownerPath(name)).json(), {
		id: endpoint.id,
		pid: endpoint.pid,
	});
	return endpoint;
}

async function assertRuntimeRemoved(
	name: string,
	socketPath: string,
): Promise<void> {
	for (const path of [ownerPath(name), socketPath]) {
		await assert.rejects(lstat(path), { code: "ENOENT" }, path);
	}
}

async function waitForSocketRelease(socketPath: string): Promise<void> {
	const deadline = performance.now() + 10_000;
	while (existsSync(socketPath)) {
		assert(
			performance.now() < deadline,
			`Daemon did not release ${socketPath}`,
		);
		await Bun.sleep(50);
	}
}

async function checkOfflineQueries(): Promise<void> {
	await mkdir(env.XDG_RUNTIME_DIR);
	const occupied = join(env.XDG_RUNTIME_DIR, "occupied");
	await writeFile(occupied, "occupied");
	assert.match(await run("--help"), /--observe/);
	assert.match(await run("--version"), /^boathook /);
	assert.match(
		await run("help", "snapshot"),
		/boathook \[--json\] --session NAME snapshot/,
	);
	assert.ok(
		(await run("help", "help")).includes("boathook [--json] help [COMMAND]"),
	);
	assert.match(await run("help", "version"), /boathook \[--json\] version/);
	assert.match(
		await run("help", "plugin"),
		/boathook \[--json\] plugin install SOURCE/,
	);
	assert.equal(
		await run("plugin", "install", "example", "--help"),
		await run("help", "plugin", "install"),
	);
	assert.equal(await run("completions"), await run("completions", "bash"));
	assert.match(await run("help", "tab"), /tab rename/);
	for (const action of ["start", "restart"]) {
		assert.doesNotMatch(
			await run("session", action, "qa", "--help"),
			/--idle-timeout/,
		);
		const removed = await command([
			"--json",
			"session",
			action,
			"qa",
			"--idle-timeout",
			"90",
		]);
		assert.equal(removed.code, 2, removed.out);
		assert.equal(JSON.parse(removed.out).error.code, "INVALID_ARGUMENTS");
	}
	const scriptHelp = await run("help", "run-code");
	assert.match(scriptHelp, /--input-json/);
	assert.match(scriptHelp, /--filename/);
	const networkParts = [
		"request-headers",
		"response-headers",
		"request-body",
		"response-body",
	];
	const networkHelp = await run("help", "network");
	assert.match(networkHelp, /frames/);
	const framesHelp = JSON.parse(
		await run("--json", "help", "network", "frames"),
	).data.commands[0];
	assert.deepEqual(framesHelp.flags, ["--direction", "--content"]);
	assert.deepEqual(framesHelp.schema.args.required, ["id"]);
	const addHelp = await run("help", "intercept", "add");
	assert.match(addHelp, /--method/);
	assert.match(addHelp, /--handler/);
	assert.match(addHelp, /websocket/);
	assert.match(addHelp, /--passthrough/);
	assert.doesNotMatch(addHelp, /--resource-type/);
	for (const path of [
		["intercept", "add"],
		...["requests", "request", "frames", ...networkParts].map((part) => [
			"network",
			part,
		]),
	]) {
		const info = JSON.parse(await run("--json", "help", ...path)).data
			.commands[0];
		assert.ok(info.usage.includes("[--json]"), info.name);
		for (const flag of info.flags)
			assert.ok(info.schema.options.properties[flag].description, flag);
		if (info.name === "network requests")
			assert.match(info.usage, /\nboathook .* network requests --clear\n/);
	}
	for (const part of networkParts) {
		assert.ok(networkHelp.includes(part), part);
		const help = JSON.parse(await run("--json", "help", "network", part)).data;
		assert.ok(help.commands[0].usage.includes(`network ${part} <id>`));
		assert.deepEqual(help.commands[0].schema.args.required, ["id"]);
		assert.ok(help.commands[0].flags.includes("--filename"));
	}
	for (const shell of ["bash", "zsh", "fish"]) {
		assert.match(await run("completions", shell), /--boathook-complete/);
		assert.equal(await complete(shell, "--timeout", "invalid", "s"), "");
		assert.match(await complete(shell, "--obs"), /--observe/);
		assert.match(await complete(shell, "--ste"), /--step/);
		assert.match(await complete(shell, "video", "ma"), /^mark$/m);
		assert.match(await complete(shell, "video", "start", "--tit"), /--title/);
		const roots = await complete(shell, "");
		assert.doesNotMatch(
			roots,
			/(?:^|[\t\v])(errors|tap|do|compliance|security|security-scan|design-audit|i18n|report|replay|healthcheck)(?:[:\t\v]|$)/m,
		);
		assert.match(await complete(shell, "gesture", "ta"), /^tap(?:[:\t\v]|$)/m);
		const consoleFlags = await complete(shell, "console", "--");
		for (const flag of ["--level", "--exceptions", "--clear"])
			assert.ok(consoleFlags.includes(flag));
		const networkActions = await complete(shell, "network", "");
		for (const part of networkParts) assert.ok(networkActions.includes(part));
		assert.match(networkActions, /frames/);
		assert.match(
			await complete(shell, "network", "frames", "id", "--d"),
			/--direction/,
		);
		assert.match(
			await complete(shell, "intercept", "add", "list", "--h"),
			/--handler/,
		);
		const flags = await complete(shell, "intercept", "add", "list", "--");
		assert.match(flags, /--type/);
		assert.match(flags, /--passthrough/);
		assert.doesNotMatch(flags, /--resource-type/);
		assert.match(
			await complete(shell, "session", "re"),
			/(?:^|[\t\v])rename(?:[:\t\v]|$)/m,
		);
		assert.doesNotMatch(
			await complete(shell, "session", "restart", "qa", "--idle"),
			/--idle-timeout/,
		);
		assert.doesNotMatch(
			await complete(shell, "session", "remove", "--"),
			/--idle-timeout/,
		);
		const snapshot = await complete(shell, "--session", "qa", "snapshot", "-");
		assert.match(snapshot, /^-i$/m);
		assert.match(snapshot, /^--interactive$/m);
		for (const flag of [
			"--text",
			"--regex",
			"--max-results",
			"--since",
			"--delta",
		])
			assert.ok(snapshot.split("\n").includes(flag), flag);
		assert.doesNotMatch(snapshot, /--full/);
		const diff = await complete(shell, "diff", "");
		assert.match(diff, /screenshot/);
		assert.match(diff, /url/);
		assert.doesNotMatch(diff, /(?:^|[\t\v])snapshot(?:[:\t\v]|$)/m);
		const capture = await complete(shell, "screenshot", "take", "--");
		assert.match(capture, /--full/);
		assert.doesNotMatch(
			capture,
			/--if-changed|--threshold|--screenshot-format|--screenshot-quality/,
		);
		assert.match(
			await complete(shell, "diff", "screenshot", "--"),
			/--threshold/,
		);
		assert.match(await complete(shell, "diff", "url", "--"), /--threshold/);
		assert.match(await complete(shell, "run-code", "--file"), /--filename/);
		assert.match(await complete(shell, "run-code", "--input-"), /--input-json/);
		assert.match(
			await complete(shell, "frame", "switch", "--sel"),
			/--selector/,
		);
	}
	const discovered = JSON.parse(await run("--json", "--llms-full")).data;
	assert(discovered.globals.includes("--step"));
	const video = discovered.commands.find(
		(item: { name: string }) => item.name === "video",
	);
	assert(video.actions.start.flags.includes("--title"));
	assert.deepEqual(video.actions.mark.schema.args.required, ["label"]);
	const videoHelp = await run("help", "video");
	for (const entry of ["video mark", "--title", "--step"])
		assert(videoHelp.includes(entry));
	assert.match(await complete("bash", "session", "lo"), /logs/);
	assert.match(await complete("bash", "session", "logs", "--o"), /--out/);
	assert.match(await run("help", "session", "logs"), /--out/);
	const logs = discovered.commands.find(
		(item: { name: string }) => item.name === "session logs",
	);
	assert.deepEqual(logs.schema.options.required, ["out"]);
	// A known namespace without an action is an argument error, with or without a session.
	const groups = new Set<string>();
	for (const { name } of discovered.commands) {
		const words = name.split(" ");
		for (let end = 1; end < words.length; end++)
			groups.add(words.slice(0, end).join(" "));
	}
	for (const group of groups) {
		const result = await command(["--json", ...group.split(" ")]);
		assert.equal(result.code, 2, group);
		assert.equal(JSON.parse(result.out).error.code, "INVALID_ARGUMENTS", group);
	}

	assert(discovered.globals.includes("--observe"));
	for (const path of [
		["run-code"],
		["eval"],
		["viewport", "set"],
		["click"],
		["find", "role"],
		["press"],
		["form"],
		["goto"],
	]) {
		const item = JSON.parse(await run("--json", "help", ...path)).data
			.commands[0];
		assert.match(item.usage, /^boathook \[--observe\]/);
		assert(!item.flags.includes("--observe"));
	}
	assert.doesNotMatch(await run("help", "title"), /--observe/);
	assert.match(await run("help", "frame"), /frame switch .*--selector/);
	assert.deepEqual(
		discovered.commands.find((item: { name: string }) => item.name === "frame")
			.actions.switch.flags,
		["--selector"],
	);
	const scripts = discovered.commands.filter(
		({ name }: { name: string }) => name === "run-code",
	);
	assert.equal(scripts.length, 1);
	assert.deepEqual(Object.keys(scripts[0].schema.args.properties), [
		"code",
		"args",
	]);
	assert.equal(scripts[0].schema.args.properties.args.afterSeparator, true);
	assert.deepEqual(scripts[0].flags, ["--filename", "--input-json", "--input"]);
	const snapshot = discovered.commands.find(
		({ name }: { name: string }) => name === "snapshot",
	);
	assert.equal(snapshot.schema.options.properties["-i"].type, "boolean");
	assert.equal(
		snapshot.schema.options.properties["--interactive"].type,
		"boolean",
	);
	assert.equal(snapshot.schema.options.properties["--selector"].type, "string");
	for (const flag of ["--text", "--regex", "--max-results", "--since"])
		assert.equal(snapshot.schema.options.properties[flag].type, "string");
	assert.equal(snapshot.schema.options.properties["-f"], undefined);
	assert.equal(snapshot.schema.options.properties["--full"], undefined);
	assert.equal(snapshot.schema.options.properties["--delta"].type, "boolean");
	for (const name of ["flow", "record", "test-matrix", "run", "page-eval"])
		assert(
			!discovered.commands.some(
				(c: { name: string }) =>
					c.name === name || c.name.startsWith(`${name} `),
			),
		);
	for (const name of [
		"click",
		"snapshot",
		"plugin install",
		"plugin enable",
		"plugin disable",
		"session restart",
		"session rename",
		"tab",
		"session stop",
		"template rename",
	]) {
		assert(
			discovered.commands.some(
				(command: { name: string }) => command.name === name,
			),
			name,
		);
	}
	for (const name of ["quit", "ping", "repl", "boathook:shutdown"]) {
		assert(
			!discovered.commands.some(
				(command: { name: string }) => command.name === name,
			),
		);
	}
	assert.deepEqual(JSON.parse(await run("--json", "session", "list")), {
		ok: true,
		kind: "result",
		command: "session list",
		data: [],
	});
	for (const [expected, code, exit, args] of [
		["boathook", "COMMAND_NOT_FOUND", 2, ["not-a-command", "secret"]],
		[
			"session logs",
			"INVALID_ARGUMENTS",
			2,
			["session", "logs", "demo", "--out", "secret", "--out", "other"],
		],
		[
			"storage local set",
			"INVALID_ARGUMENTS",
			2,
			[
				"--session",
				"missing",
				"storage",
				"local",
				"set",
				"k",
				"v",
				"--unknown",
			],
		],
		["network request", "SESSION_REQUIRED", 2, ["network", "request", "id"]],
		[
			"intercept add",
			"SESSION_NOT_FOUND",
			2,
			["--session", "missing", "intercept", "add", "**/path", "--abort"],
		],
		[
			"plugin",
			"SESSION_NOT_FOUND",
			2,
			["--session", "missing", "plugin", "unknown", "secret"],
		],
	] as const) {
		const result = await command(["--json", ...args], undefined, scratch, {
			BOATHOOK_SESSION: "",
		});
		assert.equal(result.code, exit, result.out);
		const receipt = JSON.parse(result.out);
		assert.equal(receipt.ok, false);
		assert.equal(receipt.command, expected);
		assert.equal(receipt.error.code, code);
	}
	console.log(
		"PASS: JSON paths are resolved before validation and never include arguments",
	);
	const lateFormat = await command(["session", "list", "--format", "json"]);
	assert.equal(lateFormat.code, 2);
	assert.match(lateFormat.err, /^INVALID_ARGUMENTS:/);
	const missingName = await command(["--json", "session", "start"]);
	assert.equal(missingName.code, 2);
	assert.equal(JSON.parse(missingName.out).error.code, "INVALID_ARGUMENTS");
	for (const invalid of [
		["ls"],
		["session", "ls"],
		["session", "list", "extra"],
		["session", "logs", "--out", "x"],
		["session", "logs", "qa"],
		["session", "logs", "qa", "extra", "--out", "x"],
		["session", "logs", "qa", "--out", "a", "--out", "b"],
		["session", "list", "--idle", "0d"],
		["session", "list", "--idle", "7"],
		["--session", "missing", "session", "list"],
		["--observe", "session", "list"],
		["--observe=bad", "--llms-full"],
		["--observe", "--observe", "title"],
		["template", "ls"],
		["plugin", "list", "--typo"],
		["plugin", "list", "extra"],
		["plugin", "list", "--"],
		["--tab", "B", "plugin", "list"],
		["--session", "missing", "plugin", "install", "unused"],
		["--session", "missing", "--timeout", "50", "plugin", "enable", "unused"],
		["--observe", "plugin", "unused", "action"],
		["--timeout", "1", "plugin", "list"],
		["--tab", "B", "config", "inspect"],
		["devices", "search", "   "],
		["devices", "info", "   "],
		["tab", "typo", "--help"],
		["help", "trace", "typo"],
		["--format=json", "session", "list"],
		["start", "qa"],
		["status", "qa"],
		["https://example.com"],
	]) {
		const result = await command(["--json", ...invalid]);
		assert.notEqual(result.code, 0, invalid.join(" "));
		assert.equal(JSON.parse(result.out).ok, false);
	}
	for (const path of [
		["plugin", "install"],
		["plugin", "list"],
		["session", "remove"],
		["screenshot", "clean"],
		["trace", "stop"],
		["tab", "list"],
	]) {
		const before = JSON.parse(await run("--json", "help", ...path)).data;
		const after = JSON.parse(await run("--json", ...path, "--help")).data;
		assert.deepEqual(before, after);
		assert.equal(before.commands[0].name, path.join(" "));
	}
	const overlong = "a".repeat(65);
	for (const args of [
		["session", "start", overlong],
		["session", "start", "qa", "--template", overlong],
		["session", "rename", "qa", overlong],
		["template", "rename", "baseline", overlong],
		["template", "save", "baseline", "--from-session", overlong],
	]) {
		const result = await command(["--json", ...args]);
		assert.equal(result.code, 2, result.out);
		assert.match(result.out, /64/);
	}
	const invalidEnv = await command(["--json", "title"], undefined, scratch, {
		BOATHOOK_SESSION: overlong,
	});
	assert.equal(invalidEnv.code, 2, invalidEnv.out);
	assert.match(invalidEnv.out, /64/);
	assert.equal(await readFile(occupied, "utf8"), "occupied");
	assert.deepEqual((await readdir(scratch)).sort(), ["run"]);
}

async function clickCheck(name: string, selector = "--session"): Promise<void> {
	const snapshot = await run(selector, name, "snapshot", "-i");
	const ref = snapshot.match(/(@e\d+) \[button\] "Run check"/)?.[1];
	assert.ok(ref, snapshot);
	await run(selector, name, "click", ref);
}

async function checkSessions(url: string) {
	delayFirstNavigation = true;
	const [one, two] = await Promise.all([
		run("--json", "session", "start", "qa", "--url", url),
		run("--json", "session", "start", "qa", "--url", url),
	]);
	const first = JSON.parse(one).data;
	assert.equal(first.name, "qa");
	assert.equal(first.state, "running");
	assert(!Object.hasOwn(first, "text"));
	assert.equal(first.idleTimeout, 0, "no local session policy means no timer");
	assert.equal(new Date(first.lastUsedAt).toISOString(), first.lastUsedAt);
	const inventory = async () =>
		JSON.parse(await run("--json", "session", "list")).data.find(
			(s: { name: string }) => s.name === "qa",
		);
	const listed = await inventory();
	assert.equal(listed.pid, first.pid);
	assert.equal(listed.state, first.state);
	assert(!Object.hasOwn(listed, "text"));
	assert.match(await run("session", "list"), /NAME\tSTATE\tLAST USED/);
	assert.match(await run("session", "status", "qa"), /LAST USED/);
	for (const cmd of [
		["tab", "list"],
		["frame", "list"],
		["intercept", "list"],
		["throttle", "status"],
		["viewport", "get"],
		["console", "--exceptions"],
		["network", "requests"],
	]) {
		await run("--session", "qa", ...cmd);
		assert.equal(
			(await inventory()).lastUsedAt,
			first.lastUsedAt,
			cmd.join(" "),
		);
	}
	for (const argv of [
		["clipboard", "paste", "--origin", "invalid"],
		["clipboard", "read", "--origin", "invalid"],
		["network", "requests", "--clear", "--status", "200"],
		["form", "--data", "invalid"],
		["frame", "switch"],
		["storage", "local", "clear", "--origin", "invalid", "--dry-run"],
		["cookies", "clear", "--url", "invalid"],
		["tab", "rename"],
		["tab", "rename", "t-reserved"],
		["tab", "missing"],
		["wait", "delay", "50"],
		["wait", "#status", "--state", "unknown"],
		["viewport"],
		["viewport", "set", "0x0"],
		["viewport", "set", "--device", "unknown-device"],
		["viewport", "set", "100", "200", "--preset", "mobile"],
		["goto", url, "--viewport", "0x0"],
		["throttle", "status", "--latency", "2"],
		["wait", "#status", "--text", "mixed"],
	]) {
		const rejected = await command(["--json", "--session", "qa", ...argv]);
		assert.equal(rejected.code, 2, rejected.out);
	}
	assert.equal((await inventory()).lastUsedAt, first.lastUsedAt);
	for (const value of ["0d", "7", "1.5d", "999999999999d"]) {
		const rejected = await command([
			"--json",
			"session",
			"list",
			"--idle",
			value,
		]);
		assert.equal(rejected.code, 2, rejected.out);
		assert.equal(JSON.parse(rejected.out).error.code, "INVALID_ARGUMENTS");
	}
	await run("--session", "qa", "title");
	assert.ok((await inventory()).lastUsedAt > first.lastUsedAt);
	assert.deepEqual(
		JSON.parse(
			await run("--json", "session", "list", "--running", "--idle", "7d"),
		).data,
		[],
	);
	for (const group of ["screenshot", "video", "trace"]) {
		const unsafe = await command([
			"--json",
			"--session",
			"qa",
			group,
			"clean",
			"7d",
			"--dry-run",
		]);
		assert.equal(JSON.parse(unsafe.out).error.code, "INVALID_ARGUMENTS");
		const preview = JSON.parse(
			await run(
				"--json",
				"--session",
				"qa",
				group,
				"clean",
				"--older-than",
				"7d",
				"--dry-run",
			),
		);
		assert.equal(preview.data.dryRun, true);
	}
	for (const group of [
		"tab",
		"video",
		"trace",
		"screenshot",
		"frame",
		"intercept",
		"vrt",
	]) {
		const inventory = JSON.parse(
			await run("--json", "--session", "qa", group, "list"),
		);
		assert(Array.isArray(inventory.data), group);
	}
	for (const action of [["list"], ["search", "iphone"], ["info", "iPhone SE"]])
		await run("--json", "devices", ...action);
	assert.equal(first.pid, JSON.parse(two).data.pid);
	console.log("PASS: concurrent starts share one daemon after slow navigation");
	assert.equal(
		await run("--session", "qa", "eval", "document.body.dataset.display"),
		"block",
	);
	await clickCheck("qa");
	assert.equal(await run("--session", "qa", "title"), "Smoke clicked");
	await run("session", "start", "qb", "--url", url);
	assert.equal(await run("--session", "qb", "title"), "Smoke ready");
	process.kill(first.pid, "SIGSTOP");
	try {
		const [all, running] = await Promise.all([
			run("--json", "session", "list"),
			run("--json", "session", "list", "--running"),
		]);
		assert.deepEqual(
			JSON.parse(all).data.map(
				({ name, state }: { name: string; state: string }) => [name, state],
			),
			[
				["qa", "unknown"],
				["qb", "running"],
			],
		);
		assert.deepEqual(
			JSON.parse(running).data.map(({ name }: { name: string }) => name),
			["qb"],
		);
	} finally {
		process.kill(first.pid, "SIGCONT");
	}
	const alias = join(scratch, "profile-alias");
	await symlink(dirname(state), alias);
	const viaAlias = (...args: string[]) =>
		command(["--json", ...args], undefined, scratch, {
			BOATHOOK_STATE_DIR: join(alias, basename(state)),
		});
	const statusViaAlias = await viaAlias("session", "status", "qa");
	assert.equal(
		JSON.parse(statusViaAlias.out).data?.pid,
		first.pid,
		statusViaAlias.out,
	);
	for (const args of [
		["session", "rename", "qa", "moved"],
		["session", "remove", "qa", "--yes"],
	]) {
		const rejected = await viaAlias(...args);
		assert.equal(
			JSON.parse(rejected.out).error?.code,
			"SESSION_BUSY",
			rejected.out,
		);
	}
	const stoppedViaAlias = await viaAlias("session", "stop", "qa");
	assert.equal(
		JSON.parse(stoppedViaAlias.out).data?.state,
		"stopped",
		stoppedViaAlias.out,
	);
	const stopped = await command(["--json", "--session", "qa", "title"]);
	assert.equal(stopped.code, 2);
	assert.equal(JSON.parse(stopped.out).error.code, "SESSION_STOPPED");
	console.log(
		"PASS: session aliases share one daemon and a paused daemon only affects its own list entry",
	);
	await run("session", "start", "qa");
	assert.equal(await run("--session", "qa", "title"), "Smoke restored");
	assert.equal(await run("--session", "qb", "title"), "Smoke ready");
	assert.equal(await run("--session", "qa", "url"), url);

	const target = ["--session", "qa"];
	assert.deepEqual(JSON.parse(await run("--json", ...target, "url")).data, {
		url,
	});
	await run(...target, "eval", 'document.title = "42"');
	assert.deepEqual(JSON.parse(await run("--json", ...target, "title")).data, {
		title: "42",
	});
	const extra = await command(["--json", ...target, "title", "extra"]);
	assert.equal(JSON.parse(extra.out).error.code, "INVALID_ARGUMENTS");
	const titleScript = join(scratch, "title.ts");
	await writeFile(titleScript, "export default ({ page }) => page.title();");
	assert.equal(
		JSON.parse(
			await run("--json", ...target, "run-code", "--filename", titleScript),
		).data,
		"42",
	);
	assert.equal(
		JSON.parse(await run("--json", ...target, "eval", "42")).data,
		42,
	);
	const invalidScript = join(scratch, "invalid-result.ts");
	await writeFile(invalidScript, "export default () => 42n;");
	const invalid = await command([
		"--json",
		...target,
		"run-code",
		"--filename",
		invalidScript,
	]);
	assert.equal(JSON.parse(invalid.out).error.code, "INVALID_COMMAND_RESULT");
	console.log(
		"PASS: text and script values keep their types and invalid results are rejected",
	);
}

async function checkIdleShutdown(url: string) {
	const restarted = JSON.parse(
		await run(
			"--json",
			"session",
			"restart",
			"qa",
			"--config",
			await writeConfigFile(
				JSON.stringify({ session: { stopIfIdleFor: "2s" } }),
			),
		),
	).data;
	assert.equal(restarted.idleTimeout, 2);
	// The idle clock starts at daemon readiness. Inspecting the configuration
	// and launching another CLI can consume the entire two-second interval.
	const { socketPath, token } = await daemonEndpoint("qa");
	const receipt = await sendPayload(
		socketPath,
		{
			token,
			command: "run-code",
			input: { code: "await Bun.sleep(2200); return page.title();" },
		},
		10_000,
	);
	assert.ok(receipt.ok && "data" in receipt, JSON.stringify(receipt));
	assert.equal(receipt.data, "Smoke restored");
	const sessionStore = storage().session(state, storageId("qa"));
	const live = await sendPayload(
		socketPath,
		{ token, command: instanceCommand },
		2_000,
	);
	assert.ok(live.ok && "data" in live);
	const { lastUsedAt } = live.data as { lastUsedAt: string };
	assert.ok(lastUsedAt > restarted.lastUsedAt);
	assert.equal(sessionStore.read()?.lastUsedAt, null);

	await waitForSocketRelease(socketPath);
	await assertRuntimeRemoved("qa", socketPath);
	assert.equal(sessionStore.read()?.lastUsedAt, lastUsedAt);
	const current = JSON.parse(
		await run("--json", "session", "status", "qa"),
	).data;
	assert.equal(current.name, "qa");
	assert(!Object.hasOwn(current, "text"));
	assert.equal(current.state, "stopped");
	assert.equal(current.activeUrl, url);
	assert.equal(
		current.lastUsedAt,
		lastUsedAt,
		"idle shutdown must not renew LAST USED",
	);

	await run(
		"session",
		"start",
		"qa",
		"--config",
		await writeConfigFile(JSON.stringify({ session: { stopIfIdleFor: "1d" } })),
	);
	assert.equal(await run("--session", "qa", "title"), "Smoke restored");
}

async function checkRetention() {
	const root = await mkdtemp(join(scratch, "retention-"));

	const readWorker = () =>
		(
			storage().settings(root).readCleanup() as {
				worker?: { id: string; pid: number };
			} | null
		)?.worker;
	const expired = join(root, "sessions", storageId("expired"));
	const invoke = (...args: string[]) =>
		command(["--json", ...args], undefined, scratch, {
			BOATHOOK_STATE_DIR: root,
		});
	const runSession = async (...args: string[]) => {
		const result = await invoke("session", ...args);
		assert.equal(result.code, 0, JSON.stringify(result));
		return JSON.parse(result.out).data;
	};
	try {
		setSettings(root, JSON.stringify({ browser: { args: [] } }));
		assert.equal((await runSession("start", "expired")).idleTimeout, 0);
		assert.equal(!!readWorker(), false);
		setSettings(
			root,
			'{"session": {"stopIfIdleFor": "10m", // "deleteIfIdleFor": "7d"\n}}',
		);
		assert.equal((await runSession("restart", "expired")).idleTimeout, 600);
		await runSession("stop", "expired");
		assert.equal(!!readWorker(), false);
		const saved = await invoke(
			"template",
			"save",
			"seed",
			"--from-session",
			"expired",
		);
		assert.equal(saved.code, 0, saved.out);
		const store = storage().session(root, storageId("expired"));
		const savedSession = store.read();
		assert(savedSession);
		store.saveUsage(
			savedSession.revision,
			new Date(Date.now() - 7 * 86_400_000).toISOString(),
		);

		const check = join(root, "expired-login.ts");
		await writeFile(
			check,
			'export default async () => ({ state: "expired" });',
		);
		setSettings(root, JSON.stringify({ session: { deleteIfIdleFor: "7d" } }));
		const denied = await invoke(
			"session",
			"start",
			"needs-login",
			"--template",
			"seed",
			"--config",
			await writeConfigFile(JSON.stringify({ login: { check } })),
		);
		assert.equal(JSON.parse(denied.out).error.code, "NEEDS_LOGIN");
		const pending = await runSession("status", "needs-login");
		assert.equal(pending.state, "running");
		assert.equal(pending.idleTimeout, 0);
		assert.ok(!!readWorker(), "a failed login check must not bypass retention");
		const first = readWorker();
		assert(first);
		console.log(
			"PASS: a template session awaiting login still registers for idle deletion",
		);

		setSettings(
			root,
			JSON.stringify({
				session: { stopIfIdleFor: "1d", deleteIfIdleFor: "7d" },
			}),
		);
		assert.equal(
			(await runSession("start", "active")).idleTimeout,
			defaultIdleSeconds,
		);
		assert.equal(
			(
				await runSession(
					"restart",
					"active",
					"--config",
					await writeConfigFile(
						JSON.stringify({ session: { stopIfIdleFor: "2m" } }),
					),
				)
			).idleTimeout,
			120,
		);
		assert.equal((await runSession("start", "active")).idleTimeout, 120);
		assert.equal(readWorker()?.id, first.id);
		const until = performance.now() + 10_000;
		while (existsSync(expired)) {
			assert(
				performance.now() < until,
				"retention worker did not remove the expired profile",
			);
			await Bun.sleep(100);
		}
		assert.equal((await runSession("status", "active")).state, "running");
		console.log(
			"PASS: independent idle rules, commented-out deletion, one-day stop, seven-day deletion, idle override and one worker",
		);
	} finally {
		setSettings(root, {});
		for (const name of ["active", "expired", "needs-login"])
			await command(["session", "stop", name], undefined, scratch, {
				BOATHOOK_STATE_DIR: root,
			});
		const worker = readWorker();
		if (worker && inspectProcess(worker.pid)?.hasArgument(worker.id))
			process.kill(worker.pid, "SIGTERM");
	}
}

async function checkInstanceLimits() {
	const root = await mkdtemp(join(scratch, "instance-limits-"));

	const isolated = { BOATHOOK_STATE_DIR: root };
	const invoke = (...args: string[]) =>
		command(["--json", "session", ...args], undefined, scratch, isolated);
	const setLimit = (maxConcurrentInstances: number | "unlimited") =>
		setSettings(root, { session: { maxConcurrentInstances } });
	const names = ["slot-a", "slot-b", "slot-c"];
	function assertAccepted(result: Awaited<ReturnType<typeof command>>) {
		assert.equal(result.code, 0, result.out || result.err);
		return JSON.parse(result.out).data;
	}
	function assertLimited(result: Awaited<ReturnType<typeof command>>) {
		assert.equal(result.code, 3, result.out || result.err);
		assert.equal(JSON.parse(result.out).error.code, "SESSION_LIMIT_REACHED");
	}

	// Block both daemons in plugin preparation before either owns a browser.
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let requests = 0;
	const gate = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch() {
			if (++requests === 2) entered.resolve();
			await release.promise;
			return new Response("ok");
		},
	});
	const launches: ReturnType<typeof invoke>[] = [];
	try {
		const plugin = join(root, "prepare.ts");
		await Bun.write(
			plugin,
			`import { definePlugin } from ${sdkImport};
			await (await fetch(${JSON.stringify(gate.url.href)})).text();
			export default definePlugin({ name: "slot", version: "0.1.0", create: () => ({}) });`,
		);
		const input = await writeConfigFile(
			JSON.stringify({ plugins: [{ id: "slot", entry: plugin }] }),
		);
		await setLimit(2);
		launches.push(
			invoke("start", "slot-a", "--config", input),
			invoke("start", "slot-b", "--config", input),
		);
		await withTimeout(() => entered.promise, 15_000);
		assertLimited(await invoke("start", "slot-c"));
		const starting = names.slice(0, 2).map((name) => ({
			name,
			state: "starting",
			lastUsedAt: null,
		}));
		assert.deepEqual(assertAccepted(await invoke("list")), starting);
		assert.deepEqual(
			assertAccepted(await invoke("status", "slot-a")),
			starting[0],
		);
		assert.deepEqual(assertAccepted(await invoke("list", "--running")), []);
		assert.deepEqual(assertAccepted(await invoke("list", "--idle", "1m")), []);
		release.resolve();
		for (const result of await Promise.all(launches)) assertAccepted(result);
		assert.deepEqual(
			assertAccepted(await invoke("list")).map(
				({ name, state }: { name: string; state: string }) => [name, state],
			),
			[
				["slot-a", "running"],
				["slot-b", "running"],
			],
		);
		console.log(
			"PASS: reservations appear as starting until the session is published",
		);

		await setLimit(1);
		assert.equal(
			assertAccepted(await invoke("start", "slot-a")).state,
			"running",
		);
		assert.equal(
			assertAccepted(await invoke("restart", "slot-b")).state,
			"running",
		);
		assertAccepted(await invoke("stop", "slot-a"));
		assertLimited(await invoke("restart", "slot-a"));
		assertAccepted(await invoke("stop", "slot-b"));

		const failed = await command(
			["--json", "session", "start", "slot-c"],
			undefined,
			scratch,
			{ ...isolated, BOATHOOK_CHROME_EXECUTABLE: join(root, "missing-chrome") },
		);
		assert.equal(JSON.parse(failed.out).error.code, "START_FAILED");
		const [first, second] = await Promise.all([
			invoke("start", "slot-a"),
			invoke("start", "slot-c"),
		]);
		assertAccepted(first.code === 0 ? first : second);
		assertLimited(first.code === 0 ? second : first);

		await setLimit("unlimited");
		assertAccepted(await invoke("start", "slot-b"));
		assert.equal(assertAccepted(await invoke("list", "--running")).length, 2);
		console.log(
			"PASS: starts reserve slots across processes, live restarts retain slots, and failed and stopped instances release them",
		);
	} catch (error) {
		await reportSessionLogs(root);
		throw error;
	} finally {
		release.resolve();
		await Promise.allSettled(launches);
		for (const name of names) await invoke("stop", name);
		gate.stop(true);
	}
}

async function checkAbandonedStarts() {
	const root = await mkdtemp(join(scratch, "abandoned-start-"));
	const entered = join(root, "entered");
	const release = join(root, "release");
	const plugin = join(root, "block-start.ts");
	setSettings(root, '{"session":{"maxConcurrentInstances":1}}');
	await Bun.write(
		plugin,
		`
		import { definePlugin } from ${sdkImport};
		export default definePlugin({ name: "block-start", version: "0.1.0", create: () => ({
			async prepareContext() {
				await Bun.write(${JSON.stringify(entered)}, "entered");
				while (!(await Bun.file(${JSON.stringify(release)}).exists())) await Bun.sleep(100);
			},
		}) });`,
	);
	const config = await writeConfigFile(
		JSON.stringify({ plugins: [{ id: "block-start", entry: plugin }] }),
	);
	const isolated = { ...env, BOATHOOK_STATE_DIR: root };
	const invoke = (...args: string[]) =>
		command(["--json", "session", ...args], undefined, scratch, isolated);
	const reservation = (name: string) =>
		storage().session(root, storageId(name)).reservation();

	async function abandon(name: string) {
		await rm(entered, { force: true });
		const launcher = Bun.spawn(
			[binary, "session", "start", name, "--config", config],
			{
				cwd: scratch,
				env: isolated,
				stdout: "ignore",
				stderr: "inherit",
			},
		);
		try {
			// prepareContext runs after daemon preparation and Chrome launch.
			const readyBy =
				performance.now() + daemonPrepareTimeoutMs + browserStartTimeoutMs;
			while (!existsSync(entered)) {
				assert(
					launcher.exitCode === null && launcher.signalCode === null,
					`${name} launcher exited before prepareContext (${launcher.signalCode ?? launcher.exitCode})`,
				);
				assert(
					performance.now() < readyBy,
					`${name} timed out waiting for prepareContext`,
				);
				await Bun.sleep(25);
			}
			const { instance } = reservation(name) as {
				instance: { id: string; pid: number; socketPath: string };
			};
			assert.deepEqual(await Bun.file(ownerPath(name, root)).json(), {
				id: instance.id,
				pid: instance.pid,
			});
			assert(!storage().session(root, storageId(name)).read());
			const full = await invoke("start", "spare");
			assert.equal(JSON.parse(full.out).error.code, "SESSION_LIMIT_REACHED");
			return instance;
		} finally {
			if (launcher.exitCode === null) launcher.kill("SIGKILL");
			await launcher.exited;
		}
	}

	try {
		const first = await abandon("disconnected");
		const releasedBy = performance.now() + 12_000;
		while (true) {
			const spare = await invoke("start", "spare");
			if (spare.code === 0) break;
			assert.equal(JSON.parse(spare.out).error.code, "SESSION_LIMIT_REACHED");
			assert(
				performance.now() < releasedBy,
				"abandoned startup still occupies the slot",
			);
			await Bun.sleep(100);
		}
		assert(
			!inspectProcess(first.pid)?.hasArgument(
				instanceArgument(first.socketPath, first.id),
			),
		);
		const stoppedSpare = await invoke("stop", "spare");
		assert.equal(stoppedSpare.code, 0, stoppedSpare.out);

		const second = await abandon("cancelled");
		await Bun.write(
			ownerPath("cancelled", root),
			JSON.stringify({
				id: crypto.randomUUID(),
				pid: process.pid,
			}),
		);
		const stopped = await invoke("stop", "cancelled");
		assert.equal(stopped.code, 0, stopped.out);
		assert.equal(JSON.parse(stopped.out).data.state, "stopped");
		assert(
			!inspectProcess(second.pid)?.hasArgument(
				instanceArgument(second.socketPath, second.id),
			),
		);
		assert.equal(reservation("cancelled"), null);
		const removed = await invoke("remove", "spare", "--yes");
		assert.equal(removed.code, 0, removed.out);
		assert.equal(reservation("spare"), null);
		assert(!existsSync(join(root, "sessions", storageId("spare"))));
		assert(
			(
				await lstat(join(root, "locks", `session-${storageId("spare")}.lock`))
			).isFile(),
		);
		console.log(
			"PASS: abandoned startups release their slot and can be stopped by their recorded owner",
		);
	} catch (error) {
		await reportSessionLogs(root);
		throw error;
	} finally {
		await Bun.write(release, "release");
		for (const name of ["disconnected", "cancelled", "spare"])
			await invoke("stop", name);
	}
}

async function checkColdStart(url: string) {
	const name = "cold-start";
	sessions.add(name);
	const scoped = ["--session", name];
	await run(
		"session",
		"start",
		name,
		"--url",
		url,
		"--config",
		await writeConfigFile(
			JSON.stringify({ session: { stopIfIdleFor: "123s" } }),
		),
	);
	const previous = await daemonEndpoint(name);
	const { token } = previous;
	await run(...scoped, "eval", 'localStorage.setItem("cold-start", "kept")');
	await run("session", "stop", name);
	const report = join(scratch, "cold-start.zip");
	const receipt = JSON.parse(
		await run("--json", "session", "logs", name, "--out", report),
	);
	assert.equal(receipt.data.path, report);
	const files = await new Bun.Archive(await Bun.file(report).bytes()).files();
	const lines = await files.get("events.jsonl")?.text();
	assert(lines);
	assert(!lines.includes(token) && !lines.includes("localStorage"));
	const events = lines
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	assert(events.every((event) => event.instanceId === previous.id));
	const ready = events.find((event) => event.event === "ready");
	assert(ready?.chrome && ready.patchright && ready.boathook);
	assert.deepEqual(
		events.filter((event) => event.cmd === "eval").map((event) => event.event),
		["queued", "executing", "response"],
	);
	assert(
		events.some(
			(event) =>
				event.event === "stopped" && event.reason === "request" && event.ok,
		),
	);

	const unrelated = Bun.spawn(["sleep", "120"]);
	try {
		await seedEndpoint(
			{
				dir: dirname(ownerPath(name)),
				ownerPath: ownerPath(name),
				socketPath: previous.socketPath,
			},
			{ id: previous.id, socketPath: previous.socketPath, pid: unrelated.pid },
			token,
		);
		const listener = Bun.spawn(
			[
				process.execPath,
				"-e",
				'import {createServer} from "node:net"; createServer(s => s.resume()).listen(process.argv.at(-1), () => console.log("bound"));',
				previous.socketPath,
			],
			{ stdout: "pipe" },
		);
		try {
			const { value } = await listener.stdout.getReader().read();
			assert.equal(new TextDecoder().decode(value).trim(), "bound");
			const original = await lstat(previous.socketPath);
			const busy = await command(["--json", "session", "start", name]);
			assert.equal(JSON.parse(busy.out).error.code, "SESSION_BUSY");
			const stopped = await command(["--json", "session", "stop", name]);
			assert.equal(JSON.parse(stopped.out).error.code, "SESSION_BUSY");
			assert.equal((await lstat(previous.socketPath)).ino, original.ino);
			assert.equal(unrelated.exitCode, null);
		} finally {
			listener.kill("SIGKILL");
			await listener.exited;
		}
		assert.ok((await lstat(previous.socketPath)).isSocket());
		const status = JSON.parse(
			await run("--json", "session", "status", name),
		).data;
		assert.equal(status.state, "stopped");
		const [one, two] = await Promise.all([
			run("--json", "session", "start", name),
			run("--json", "session", "start", name),
		]);
		const first = JSON.parse(one).data;
		assert.equal(first.state, "running");
		assert.equal(first.idleTimeout, 123);
		for (const action of [
			["list"],
			["search", "iphone"],
			["info", "iPhone SE"],
		])
			await run("--json", "devices", ...action);
		assert.equal(first.pid, JSON.parse(two).data.pid);
		assert.notEqual(first.pid, unrelated.pid);
		assert.notEqual((await daemonEndpoint(name)).id, previous.id);
		assert.match(await run(...scoped, "snapshot", "-i"), /Run check/);
		const script = join(scratch, "cold-start.ts");
		await writeFile(
			script,
			'export default ({ page }) => page.evaluate(() => localStorage.getItem("cold-start"));',
		);
		assert.equal(
			JSON.parse(
				await run("--json", ...scoped, "run-code", "--filename", script),
			).data,
			"kept",
		);
		await run("session", "stop", name);
		assert.equal(unrelated.exitCode, null);
	} finally {
		unrelated.kill();
		await unrelated.exited;
	}
	console.log(
		"PASS: stale socket and reused PID allow one cold start with the saved profile and settings",
	);
}

async function checkDispatch() {
	const scoped = ["--session", "qa"];
	const release = join(scratch, "complete-operation");
	const started = join(scratch, "started-operation");
	const gate = `await Bun.write(${JSON.stringify(started)}, "started");
		while (!(await Bun.file(${JSON.stringify(release)}).exists())) await Bun.sleep(20);
		return true;`;
	const late = join(scratch, "allow-late-action");
	const code = `while (!(await Bun.file(${JSON.stringify(late)}).exists())) await Bun.sleep(20);
		await page.evaluate(() => { document.body.dataset.late = "completed"; });`;
	const running = command([
		"--json",
		...scoped,
		"--timeout",
		"20000",
		"run-code",
		gate,
	]);
	try {
		const deadline = performance.now() + 20_000;
		while (
			!existsSync(started) ||
			(await Bun.file(started).text()) !== "started"
		) {
			assert(performance.now() < deadline, "Script did not reach the gate");
			const exit = await Promise.race([running, Bun.sleep(50)]);
			if (exit)
				assert.fail(`Script exited before the gate: ${exit.out} ${exit.err}`);
		}
		const queued = await command([
			"--json",
			...scoped,
			"--timeout",
			"50",
			"eval",
			'document.body.dataset.queued = "unexpected"',
		]);
		assert.equal(queued.code, 3, queued.out);
		assert.equal(JSON.parse(queued.out).error.code, "COMMAND_NOT_STARTED");
	} finally {
		await writeFile(release, "done");
	}
	assert.equal((await running).code, 0);
	const expired = await command([
		"--json",
		...scoped,
		"--timeout",
		"500",
		"run-code",
		code,
	]);
	await writeFile(late, "done");
	assert.equal(expired.code, 3, expired.out);
	assert.equal(JSON.parse(expired.out).error.code, "COMMAND_OUTCOME_UNKNOWN");
	const details = await run(
		...scoped,
		"eval",
		"JSON.stringify({ late: document.body.dataset.late, queued: document.body.dataset.queued })",
	);
	assert.deepEqual(JSON.parse(details), {});
	console.log(
		"PASS: session script owns the queue and timed-out requests cannot run later",
	);
}

async function checkPaths() {
	const directory = join(scratch, "another directory");
	await mkdir(directory);
	const caller = await realpath(directory);
	const scoped = ["--session", "qa"];
	const screenshot = await command(
		[
			...scoped,
			"screenshot",
			"take",
			"--selector",
			"body",
			"--out",
			"relative.png",
		],
		undefined,
		caller,
	);
	assert.equal(screenshot.code, 0, screenshot.err);
	assert.equal(screenshot.out, join(caller, "relative.png"));
	const single = await command(
		[
			"--json",
			...scoped,
			"diff",
			"screenshot",
			"--selector",
			"body",
			"--baseline",
			"relative.png",
			"--output",
			"actual.png",
		],
		undefined,
		caller,
	);
	assert.equal(single.code, 0, single.out);
	const receipt = JSON.parse(single.out);
	assert.equal(receipt.data.diffPath, join(caller, "actual.png"));
	assert.equal(receipt.data.kind, "element");
	assert.deepEqual(receipt.attachments, [
		{
			name: "Screenshot diff",
			path: join(caller, "actual.png"),
			contentType: "image/png",
		},
	]);
	const diffFailure = await command(
		[
			"--json",
			...scoped,
			"diff",
			"screenshot",
			"--output",
			"no-baseline.png",
			"--baseline",
			"missing.png",
		],
		undefined,
		caller,
	);
	assert.notEqual(diffFailure.code, 0, diffFailure.out + diffFailure.err);
	assert.equal(JSON.parse(diffFailure.out).error.code, "FILE_NOT_FOUND");
	assert.equal(await Bun.file(join(caller, "no-baseline.png")).exists(), false);
	assert(await Bun.file(join(caller, "actual.png")).exists());
	assert(!(await Bun.file(join(scratch, "actual.png")).exists()));
	await run(...scoped, "trace", "start");
	const trace = await command(
		["--json", ...scoped, "trace", "stop", "--out", "trace.zip"],
		undefined,
		caller,
	);
	assert.equal(trace.code, 0, trace.out + trace.err);
	assert.equal(JSON.parse(trace.out).data.path, join(caller, "trace.zip"));
	assert.deepEqual(JSON.parse(trace.out).attachments, [
		{
			name: "Trace",
			path: join(caller, "trace.zip"),
			contentType: "application/zip",
		},
	]);
	assert((await lstat(join(caller, "trace.zip"))).size > 0);
	await checkTraceViewer(join(caller, "trace.zip"));
	const ci = await command(["--json", "ci", "init"], undefined, caller);
	assert.equal(ci.code, 0, ci.out);
	const workflow = join(caller, ".github/workflows/boathook-qa.yml");
	assert.deepEqual(JSON.parse(ci.out).data, {
		path: workflow,
		requiredVariables: ["BOATHOOK_RELEASE_URL"],
	});
	assert.match(await readFile(workflow, "utf8"), /vars\.BOATHOOK_RELEASE_URL/);
	assert(
		!(await Bun.file(
			join(scratch, ".github/workflows/boathook-qa.yml"),
		).exists()),
	);
}

async function checkTraceViewer(path: string) {
	const args = ["--session", "qa", "trace", "view", path, "--port"];
	const output = await run(...args, "0");
	const pid = Number(output.match(/PID: (\d+)/)?.[1]);
	assert(pid > 0, output);
	try {
		const url = new URL(output.match(/http:\/\/127\.0\.0\.1:\d+\//)?.[0] ?? "");
		const page = await fetch(url);
		const html = await page.text();
		assert.match(html, /Playwright Trace Viewer/);
		const script = html.match(/<script[^>]* src="([^"]+)"/)?.[1];
		assert(script);
		for (const file of [script, "sw.bundle.js", "snapshot.html"]) {
			const asset = await fetch(new URL(file, page.url));
			assert.equal(asset.status, 200, file);
			assert((await asset.arrayBuffer()).byteLength > 0);
		}
		const recording = new URL(page.url).searchParams.get("trace");
		assert(recording);
		const zip = await fetch(new URL(recording, page.url));
		assert.deepEqual(
			Buffer.from(await zip.arrayBuffer()),
			await readFile(path),
		);
		const other = encodeURIComponent(join(dirname(path), "relative.png"));
		assert.equal(
			(await fetch(new URL(`file?path=${other}`, page.url))).status,
			404,
		);
		const occupied = await command([...args, url.port]);
		assert.notEqual(occupied.code, 0, occupied.out);
	} finally {
		process.kill(pid, "SIGTERM");
	}
	console.log(
		"PASS: embedded trace viewer serves its assets and only the selected recording",
	);
}

async function checkChromeArgs() {
	const name = "chrome-args";
	sessions.add(name);

	const flags = (args: string[]) => JSON.stringify({ browser: { args } });
	const readArgs = () =>
		run(
			"--session",
			name,
			"run-code",
			'page.locator("#command_line").innerText()',
		);
	setSettings(state, flags(["--boathook-test-local"]));
	try {
		const longTemp = join(scratch, "临时".repeat(20), "目录".repeat(20));
		await mkdir(longTemp, { recursive: true });
		const config = await writeConfigFile("{}");
		const start = await command(
			[
				"session",
				"start",
				name,
				"--url",
				"chrome://version",
				"--config",
				config,
			],
			undefined,
			scratch,
			{ TMPDIR: longTemp, MAC_CHROMIUM_TMPDIR: longTemp },
		);
		assert.equal(start.code, 0, start.out + start.err);
		assert.match(await readArgs(), /--boathook-test-local/);
		setSettings(state, flags(["--boathook-test-changed"]));
		await run("session", "restart", name);
		assert.match(await readArgs(), /--boathook-test-local/);
		await run(
			"session",
			"restart",
			name,
			"--config",
			await writeConfigFile(flags([])),
		);
		assert.doesNotMatch(await readArgs(), /--boathook-test-/);
		await run("session", "stop", name);
	} finally {
		setSettings(state, {});
	}
	console.log(
		"PASS: long Chrome temp path, local args, session snapshot and opt-out",
	);
}

async function checkCommandConfig(url: string): Promise<void> {
	const name = "configured";
	const dir = join(scratch, "configured-project");
	await mkdir(dir, { recursive: true });
	const settings = {
		session: { startUrl: url },
		commands: { timeout: "60s" },
		artifacts: { retention: { screenshots: "1d" } },
		environments: {
			admin: {
				loginUrl: new URL("/signin", url).href,
				userEnvVar: "BOATHOOK_SMOKE_USERNAME",
				passEnvVar: "BOATHOOK_SMOKE_PASSWORD",
				successCondition: { elementVisible: "main" },
			},
		},
	};
	// Exercise the file and stdin boundary with the same binary used for startup.
	const input = JSON.stringify(settings);
	const file = "./session config.json";
	await writeFile(join(dir, file), input);
	const validate = ["--json", "config", "validate"];
	const [fromFile, fromStdin, missing, malformed] = await Promise.all([
		command([...validate, file], undefined, dir),
		command([...validate, "-"], input, dir),
		command([...validate, "./missing.json"], undefined, dir),
		command([...validate, "-"], "{/*comment*/}", dir),
	]);
	for (const result of [fromFile, fromStdin])
		assert.equal(result.code, 0, result.out + result.err);
	const validated = JSON.parse(fromFile.out).data;
	assert.equal(validated.valid, true);
	assert.deepEqual(JSON.parse(fromStdin.out).data, validated);
	for (const result of [missing, malformed]) {
		assert.notEqual(result.code, 0);
		assert.equal(JSON.parse(result.out).error.code, "INVALID_CONFIG");
	}
	const invalid = { BOATHOOK_STATE_DIR: join(dir, "invalid-global") };
	setSettings(
		invalid.BOATHOOK_STATE_DIR,
		'{"language":"zh-CN","session":{"stopIfIdleFor":"invalid"}}',
	);
	const [invalidFile, startup] = await Promise.all([
		command([...validate, file], undefined, dir, invalid),
		command(
			["--json", "session", "start", "invalid", "--config", file],
			undefined,
			dir,
			invalid,
		),
	]);
	assert.equal(invalidFile.code, 2);
	assert.equal(startup.code, 2);
	const failure = JSON.parse(invalidFile.out).error;
	assert.equal(failure.code, "INVALID_CONFIG");
	assert.match(failure.message, /无法读取本机配置/);
	assert.deepEqual(JSON.parse(startup.out).error, failure);
	console.log(
		"PASS: configuration input via file and stdin, malformed input and localized startup diagnostics",
	);
	sessions.add(name);
	const started = await command(
		["session", "start", name, "--config", "-"],
		JSON.stringify(settings),
		dir,
	);
	assert.equal(started.code, 0, started.out + started.err);
	const equivalent = {
		...settings,
		environments: Object.fromEntries(
			Object.entries(settings.environments).reverse(),
		),
	};
	const unchanged = await command(
		[
			"session",
			"start",
			name,
			"--config",
			await writeConfigFile(JSON.stringify(equivalent)),
		],
		undefined,
		dir,
	);
	assert.equal(unchanged.code, 0, unchanged.out + unchanged.err);
	const scoped = ["--session", name];
	const longCommand = await run(
		...scoped,
		"run-code",
		'await Bun.sleep(36000); return "long command completed";',
	);
	assert.equal(longCommand, "long command completed");
	console.log("PASS: session timeout applies to the CLI and daemon");
	const verifyTimeout = async (expected: string) => {
		const { settings } = JSON.parse(
			await run("--json", ...scoped, "config", "inspect"),
		).data;
		assert.equal(settings.commands.timeout.value, expected);
	};
	await verifyTimeout("60s");
	await run(...scoped, "assert", "visible", "#run-check");
	const untrusted = await command([
		"--json",
		...scoped,
		"login",
		"--env",
		"admin",
	]);
	assert.notEqual(untrusted.code, 0);
	assert.match(untrusted.out, /BOATHOOK_TRUST_PROJECT_CONFIG/);
	const screenshots = join(
		state,
		"sessions",
		storageId(name),
		"artifacts",
		"screenshots",
	);
	await mkdir(screenshots, { recursive: true });
	const expired = join(screenshots, "expired.png");
	await Bun.write(expired, "old artifact");
	await utimes(expired, new Date(0), new Date(0));
	await run(...scoped, "screenshot", "take");
	assert.equal(await Bun.file(expired).exists(), false);

	const next = JSON.stringify({
		...settings,
		commands: { timeout: "45s" },
	});
	const rejected = await command(
		[
			"--json",
			"session",
			"start",
			name,
			"--config",
			await writeConfigFile(next),
		],
		undefined,
		dir,
	);
	assert.equal(JSON.parse(rejected.out).error.code, "RESTART_REQUIRED");
	await verifyTimeout("60s");
	const restarted = await command(
		["session", "restart", name, "--config", await writeConfigFile(next)],
		undefined,
		dir,
	);
	assert.equal(restarted.code, 0, restarted.out + restarted.err);
	await verifyTimeout("45s");
	await run("session", "stop", name);
	env.BOATHOOK_TRUST_PROJECT_CONFIG = "1";
	try {
		await run("session", "start", name);
	} finally {
		env.BOATHOOK_TRUST_PROJECT_CONFIG = "0";
	}
	await verifyTimeout("45s");
	assert.match(
		await run(...scoped, "login", "--env", "admin"),
		/Logged in to admin/,
	);
	assert.equal(await run(...scoped, "title"), "Smoke signed in");
	await run("session", "stop", name);
	console.log(
		"PASS: project settings reach browser commands and persist across restart and reopen",
	);
}

async function checkEventCapture() {
	const name = "event-capture";
	const scoped = ["--session", name];
	sessions.add(name);
	await run(
		"session",
		"start",
		name,
		"--url",
		new URL("/event-capture", fixture.url).href,
	);
	const requested = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	drainResponse = async () => {
		requested.resolve();
		await release.promise;
		return new Response(null, { status: 204 });
	};
	try {
		await run(
			...scoped,
			"run-code",
			`page.evaluate(() => {
				void fetch("/drain", { cache: "no-store" }).then(() => console.info("subscribe smoke"));
			})`,
		);
		await withTimeout(() => requested.promise, 5_000);
		const { socketPath, token } = await daemonEndpoint(name);
		const subscription = command([
			...scoped,
			"--timeout",
			"8000",
			"subscribe",
			"--events",
			"console",
			"--idle-timeout",
			"3",
		]);
		// Probe the same daemon directly. Starting a status CLI can outlast the
		// subscription's idle window on a loaded runner.
		const admissionDeadline = performance.now() + 5_000;
		for (;;) {
			const live = await sendPayload(
				socketPath,
				{ token, command: instanceCommand },
				probeTimeoutMs,
			);
			assert(live.ok && "data" in live, "Could not inspect subscription");
			const active = instanceSchema.parse(live.data).activeCommand;
			assert(performance.now() < admissionDeadline, "subscribe did not start");
			if (active?.command === "subscribe" && active.phase === "running") break;
			await Bun.sleep(25);
		}
		release.resolve();
		const { code, out, err } = await subscription;
		assert.equal(code, 0, out + err);
		assert.notEqual(out, "", "subscribe returned no console events");
		assert.ok(
			out.split("\n").some((line) => {
				const { event, data } = JSON.parse(line);
				return event === "console" && data.text === "subscribe smoke";
			}),
			out,
		);
	} finally {
		release.resolve();
		drainResponse = undefined;
		await run("session", "stop", name);
	}
	console.log(
		"PASS: subscribe captures console events within the command deadline",
	);
}

async function checkRunCode() {
	const dir = join(scratch, "project scripts");
	const pkg = join(dir, "node_modules", "smoke-helper");
	await mkdir(pkg, { recursive: true });
	await writeFile(
		join(pkg, "package.json"),
		'{"type":"module","exports":"./index.js"}',
	);
	await writeFile(join(pkg, "index.js"), 'export default "installed package";');
	await writeFile(
		join(dir, "helper.ts"),
		'export const marker: string = "relative import";',
	);
	const source = [
		'import pkg from "smoke-helper";',
		'import { marker } from "./helper.ts";',
		"export default async ({ page, input, args }) => ({ title: await page.title(), pkg, marker, input, args });",
	].join("\n");
	const script = join(dir, "script.ts");
	await writeFile(script, source);
	const input = { filter: [true, null, "筛选"] };
	const inline = JSON.parse(
		await run(
			"--json",
			"--session",
			"qa",
			"run-code",
			"async page => ({ title: await page.title(), same: page.context() === context, input, args, aborted: signal.aborted })",
			"--input-json",
			JSON.stringify(input),
			"--",
			"--json",
			"two words",
		),
	);
	assert.equal(inline.command, "run-code");
	assert.deepEqual(inline.data, {
		title: "Smoke restored",
		same: true,
		input,
		args: ["--json", "two words"],
		aborted: false,
	});
	const result = await command(
		[
			"--json",
			"--session",
			"qa",
			"run-code",
			"--filename",
			script,
			"--input",
			"-",
			"--",
			"--json",
			"two words",
		],
		JSON.stringify(input),
	);
	assert.equal(result.code, 0, JSON.stringify(result));
	assert.deepEqual(JSON.parse(result.out).data, {
		title: "Smoke restored",
		pkg: "installed package",
		marker: "relative import",
		input,
		args: ["--json", "two words"],
	});
	await writeFile(
		script,
		source.replace("title: await page.title()", 'title: "updated script"'),
	);
	const edited = JSON.parse(
		await run(
			"--json",
			"--session",
			"qa",
			"run-code",
			"--filename",
			script,
			"--input-json",
			"null",
		),
	);
	assert.equal(edited.data.title, "updated script");
	assert.equal(edited.data.input, null);
	await writeFile(join(dir, "input.json"), JSON.stringify(input));
	for (const inputArgs of [
		["--input-json", JSON.stringify(input)],
		["--input", "input.json"],
		["--input", "-"],
	]) {
		const args = [basename(script), ...inputArgs, "--", "--json", "two words"];
		const stdin = inputArgs[1] === "-" ? JSON.stringify(input) : undefined;
		const direct = await command(
			["--json", "--session", "qa", "run-code", "--filename", ...args],
			stdin,
			dir,
		);
		const expected = { ...edited.data, input, args: ["--json", "two words"] };
		assert.equal(direct.code, 0, direct.out);
		assert.deepEqual(JSON.parse(direct.out).data, expected);
	}
	for (const args of [
		[script, "--unknown"],
		[script, "page.title()"],
		[script, "--filename", script],
		[script, "--input-json"],
		[script, "--input-json", "not json"],
		[script, "--input", "-", "--input-json", "null"],
	]) {
		const direct = await command([
			"--json",
			"--session",
			"qa",
			"run-code",
			"--filename",
			...args,
		]);
		assert.equal(direct.code, 2, direct.out);
		assert.equal(JSON.parse(direct.out).ok, false);
	}
	for (const args of [
		[],
		["  "],
		["--filename"],
		["page.title()", "extra"],
		["page.title()", "--filename", script],
	]) {
		const failure = await command([
			"--json",
			"--session",
			"qa",
			"run-code",
			...args,
		]);
		assert.equal(failure.code, 2, failure.out);
	}
	console.log(
		"PASS: run-code sources, script input validation and trailing arguments",
	);
}

async function checkCancellation() {
	const scoped = ["--json", "--session", "qa"];
	const entered = join(scratch, "entered-worker");
	const late = join(scratch, "late-worker");
	// Test worker termination within the command budget. checkRunCode covers
	// file imports separately. Record entry before yielding to any async I/O.
	const result = await command([
		...scoped,
		"--timeout",
		"800",
		"run-code",
		`const { writeFileSync } = process.getBuiltinModule("node:fs");
		writeFileSync(args[0], "entered");
		page.on("console", msg => msg.type());
		await Bun.sleep(1500);
		writeFileSync(args[1], "late");
		await page.evaluate(() => document.title = "late");`,
		"--",
		entered,
		late,
	]);
	assert.equal(result.code, 3, result.out);
	assert.equal(JSON.parse(result.out).error.code, "COMMAND_OUTCOME_UNKNOWN");
	assert(existsSync(entered), "script did not enter before the 800 ms timeout");
	await run(
		...scoped,
		"--timeout",
		"1200",
		"eval",
		'console.log("after timeout")',
	);
	await Bun.sleep(1600);
	assert(!existsSync(late), "user code continued after timeout");
	console.log(
		"PASS: run-code timeout terminates the script and releases the original tab",
	);
}

async function checkForcedStop(url: string) {
	const name = "stuck";
	sessions.add(name);
	const scope = ["--session", name];
	const directory = join(state, "sessions", storageId(name));
	const store = storage().session(state, storageId(name));

	const secondUrl = new URL("/recovery-tab", url).href;
	await run("session", "start", name, "--url", url);
	await run(...scope, "eval", 'localStorage.setItem("recovery", "saved")');
	await run(...scope, "tab", "new", secondUrl);
	assert.equal(
		JSON.parse(await run("--json", "session", "stop", name)).data.checkpoint,
		"saved",
	);
	await run("session", "start", name);

	const published = await readFile(ownerPath(name), "utf8");
	const token = (await daemonEndpoint(name)).token;
	const beforeBusy = store.read();
	assert(beforeBusy);
	const releaseWriter = holdWriter(store.location);
	try {
		const attempts = await Promise.all([
			command(["--json", "session", "stop", name]),
			command(["--json", "session", "stop", name]),
		]);
		for (const attempt of attempts) {
			assert.equal(attempt.code, 3, attempt.out);
			assert.equal(
				JSON.parse(attempt.out).error.code,
				"STORAGE_BUSY",
				attempt.out,
			);
		}
		assert.equal(await readFile(ownerPath(name), "utf8"), published);
		assert.ok((await daemonEndpoint(name)).token === token);
		assert.equal(await run(...scope, "url"), secondUrl);
	} finally {
		releaseWriter();
	}
	assert.deepEqual(store.read(), beforeBusy);
	assert.equal(
		JSON.parse(await run("--json", "session", "stop", name)).data.checkpoint,
		"saved",
	);
	await run("session", "start", name);

	const checkpoint = store.read()?.tabs;
	assert(checkpoint);
	const entered = join(scratch, "recovery-entered");
	const cancelled = join(scratch, "recovery-cancelled");
	const script = join(scratch, "stuck.ts");
	await Bun.write(
		script,
		`
		export default async ({ page, signal }) => {
			signal.addEventListener("abort", async () => {
				try {
					await page.goto(${JSON.stringify(new URL("/cancelled", url).href)});
					await Bun.write(${JSON.stringify(cancelled)}, "dispatched");
				} catch (error) {
					await Bun.write(${JSON.stringify(cancelled)}, error.name);
				}
			}, { once: true });
			await Bun.write(${JSON.stringify(entered)}, "running");
			await new Promise(() => {});
		};
	`,
	);
	const running = command([
		"--json",
		...scope,
		"--timeout",
		"20000",
		"run-code",
		"--filename",
		script,
	]);
	const startupDeadline = performance.now() + 8_000;
	while (!existsSync(entered)) {
		assert(performance.now() < startupDeadline, "Stuck script did not start");
		await Bun.sleep(50);
	}
	const stoppingAt = performance.now();
	assert.equal(
		JSON.parse(await run("--json", "session", "stop", name)).data.checkpoint,
		"retained",
	);
	assert(
		performance.now() - stoppingAt < 15_000,
		"Stop waited for the command timeout",
	);
	assert.notEqual((await running).code, 0);
	assert.equal(await readFile(cancelled, "utf8"), "AbortError");
	assert.deepEqual(store.read()?.tabs, checkpoint);
	await run("session", "start", name);
	assert.equal(await run(...scope, "url"), secondUrl);

	const instance = await daemonEndpoint(name);
	const chromeLock = await readlink(
		join(directory, "profile", "SingletonLock"),
	);
	const chrome = Number(chromeLock.match(/-(\d+)$/)?.[1]);
	const marker = instanceArgument(instance.socketPath, instance.id);
	const owned = (pid: number) => inspectProcess(pid)?.hasArgument(marker);
	const paused = [instance.pid, chrome];
	for (const pid of paused)
		assert(owned(pid), "Expected a managed fixture process");
	try {
		for (const pid of paused) process.kill(pid, "SIGSTOP");
		assert.equal(
			JSON.parse(await run("--json", "session", "stop", name)).data.checkpoint,
			"retained",
		);
		for (const pid of paused)
			assert(!owned(pid), "Fixture process is still running");
		await assertRuntimeRemoved(name, instance.socketPath);
	} finally {
		for (const pid of paused) if (owned(pid)) process.kill(pid, "SIGCONT");
	}
	await run("session", "start", name);
	const tabs = JSON.parse(await run("--json", ...scope, "tab", "list")).data;
	assert.deepEqual(
		tabs.map(({ url }: { url: string }) => url),
		[url, secondUrl],
	);
	assert.equal(await run(...scope, "url"), secondUrl);
	assert.equal(
		await run(...scope, "eval", 'localStorage.getItem("recovery")'),
		"saved",
	);
	assert.equal(await run("--session", "qb", "title"), "Smoke ready");
	// A damaged database must not prevent a verified stop or an offline export.
	const original = await readFile(store.location);
	const damaged = "invalid state";
	try {
		await writeFile(store.location, damaged);
		const stopped = JSON.parse(
			await run("--json", "session", "stop", name),
		).data;
		assert.equal(stopped.state, "stopped");
		assert.equal(stopped.issue, "STORAGE_UNAVAILABLE");
		assert.equal(stopped.checkpoint, "retained");
		await assertRuntimeRemoved(name, instance.socketPath);
		const report = join(scratch, "retained-events.zip");
		await run("session", "logs", name, "--out", report);
		assert((await lstat(report)).size > 0);
		assert.equal(await readFile(store.location, "utf8"), damaged);
	} finally {
		await writeFile(store.location, original);
	}
	console.log(
		"PASS: an unreadable store allows verified shutdown and offline logs without replacing the database",
	);
	console.log(
		"PASS: stop retries failed checkpoints and reclaims a stuck command or frozen session from its saved tabs",
	);
}

async function checkTabs() {
	const name = "qb";
	const session = ["--session", name];
	const [first] = JSON.parse(
		await run("--json", ...session, "tab", "list"),
	).data;
	await run(
		...session,
		"tab",
		"new",
		"data:text/html,<title>Second tab</title><button>Other details</button><button>Other</button><button id=second>Other</button>",
	);
	const [, second] = JSON.parse(
		await run("--json", ...session, "tab", "list"),
	).data;
	const one = [...session, "--tab", first.tabId];
	const two = [...session, "--tab", second.tabId];
	const { data: snapshot } = JSON.parse(
		await run("--json", ...one, "snapshot", "-i"),
	);
	assert.equal(snapshot.tabId, first.tabId);
	const button = snapshotRefs(snapshot.nodes).find(
		({ name }: { name: string }) => name === "Run check",
	);
	assert(button?.ref);
	const { nodes } = JSON.parse(
		await run("--json", ...two, "snapshot", "-i"),
	).data;
	const duplicates = snapshotRefs(nodes).filter(
		({ name }: { name: string }) => name === "Other",
	);
	assert.equal(duplicates.length, 2);
	assert.ok(duplicates[1]);
	await run(...two, "click", duplicates[1].ref);
	assert.equal(
		await run(...two, "eval", "document.activeElement.id"),
		"second",
	);
	assert.equal(await run(...two, "element-count", "button"), "3");
	await run(...one, "--snapshot-id", snapshot.snapshotId, "click", button.ref);
	assert.equal(await run(...one, "title"), "Smoke clicked");
	assert.equal(await run(...session, "title"), "Second tab");
	const stale = await command([
		"--json",
		...one,
		"--snapshot-id",
		snapshot.snapshotId,
		"click",
		button.ref,
	]);
	assert.equal(JSON.parse(stale.out).error.code, "STALE_REF");
	await run("session", "stop", name);
	await run("session", "start", name);
	assert.equal(await run(...two, "title"), "Second tab");
	await run(...one, "tab", "switch");
	const switched = JSON.parse(await run("--json", ...session, "tab", "list"))
		.data as Array<{ tabId: string; active: boolean }>;
	assert.equal(switched.find(({ active }) => active)?.tabId, first.tabId);
	await run(...two, "tab", "close");
	const gone = await command(["--json", ...two, "title"]);
	assert.equal(JSON.parse(gone.out).error.code, "TAB_GONE");
	console.log("PASS: tab switch and close use the explicitly selected tab");
	await run(
		...one,
		"run-code",
		`const popup = page.waitForEvent("popup");
		await page.getByRole("button", { name: "Open popup" }).click();
		await (await popup).waitForLoadState("domcontentloaded"); return true;`,
	);
	const tabs = JSON.parse(await run("--json", ...session, "tab", "list")).data;
	const popup = tabs.find(
		({ url }: { url: string }) => new URL(url).pathname === "/popup",
	);
	assert(popup?.tabId);
	const script = join(scratch, "new-tab.ts");
	const scriptUrl = "data:text/html,<title>Script tab</title>";
	await writeFile(
		script,
		`export default async ({ context }) => {
		const page = await context.newPage();
		await page.goto(${JSON.stringify(scriptUrl)});
	};`,
	);
	await run(...session, "run-code", "--filename", script);
	await run(...session, "benchmark", "--iterations", "1");
	const expected = [
		{ url: first.url },
		{ url: popup.url },
		{ url: scriptUrl, title: "Script tab" },
	];
	await waitForTabTitles(name, expected);
	const managed = {
		url: "data:text/html,<title>Managed tab</title>",
		title: "Managed tab",
	};
	await run(...session, "tab", "new", managed.url);
	await waitForTabTitles(name, [...expected, managed]);
	await run("session", "stop", name);
	await run("session", "start", name);
	const popupTarget = [...session, "--tab", popup.tabId];
	assert.equal(new URL(await run(...popupTarget, "url")).pathname, "/popup");
	const prompted = await command([
		"--json",
		...popupTarget,
		"run-code",
		"page.close({ runBeforeUnload: true })",
	]);
	assert.notEqual(prompted.code, 0, prompted.out);
	assert.match(JSON.parse(prompted.out).error.message, /beforeunload/i);
	assert.equal(new URL(await run(...popupTarget, "url")).pathname, "/popup");
	await run(...popupTarget, "run-code", "page.close()");
	const remaining = JSON.parse(
		await run("--json", ...session, "tab", "list"),
	).data;
	assert.equal(remaining.length, 3);
	assert(
		!remaining.some(({ tabId }: { tabId: string }) => tabId === popup.tabId),
	);
}

async function checkCommandRecovery(fixtureUrl: string) {
	const name = "stalled-command";
	sessions.add(name);
	const scope = ["--session", name];
	const status = async () =>
		JSON.parse(await run("--json", "session", "status", name)).data;
	const tabs = async () =>
		JSON.parse(
			await run("--json", ...scope, "--timeout", "1500", "tab", "list"),
		).data;
	const expectTimeout = async (
		code: "COMMAND_OUTCOME_UNKNOWN" | "WAIT_TIMEOUT",
		ms: number,
		...args: string[]
	) => {
		const result = await command([
			"--json",
			...scope,
			"--timeout",
			String(ms),
			...args,
		]);
		assert.equal(result.code, 3, result.out);
		assert.equal(JSON.parse(result.out).error.code, code, result.out);
	};
	const timeout = (...args: string[]) =>
		expectTimeout("COMMAND_OUTCOME_UNKNOWN", 500, ...args);
	await run("session", "start", name, "--url", fixtureUrl);
	await run(...scope, "tab", "rename", "healthy");
	await run(...scope, "tab", "new", "about:blank", "--name", "stuck");
	const original = (await tabs()).map(({ tabId }: { tabId: string }) => tabId);
	const pid = (await status()).pid;
	const assertAvailable = async () => {
		assert.equal(
			await run(...scope, "--tab", "stuck", "--timeout", "1500", "title"),
			"",
		);
		assert.equal(
			await run(...scope, "--tab", "healthy", "--timeout", "1500", "title"),
			"Smoke ready",
		);
		assert.deepEqual(
			(await tabs()).map(({ tabId }: { tabId: string }) => tabId),
			original,
		);
		assert.equal((await status()).pid, pid);
	};
	// Disconnect after the driver has begun waiting for actionability. Enabling
	// the same button afterwards must never deliver a late click or double click.
	const pendingTab = [...scope, "--tab", "stuck"];
	await run(
		...pendingTab,
		"eval",
		`document.body.innerHTML = '<button id="delayed" disabled>Wait</button>'; window.hits=0; document.querySelector("#delayed").onclick=()=>window.hits++; true`,
	);
	for (const action of ["click", "dblclick"]) {
		await run(
			...pendingTab,
			"eval",
			'document.querySelector("#delayed").disabled=true',
		);
		const waiting = Bun.spawn(
			[binary, ...pendingTab, "--timeout", "10000", action, "#delayed"],
			{ env, stdout: "ignore", stderr: "ignore" },
		);
		try {
			const end = performance.now() + 5000;
			for (;;) {
				const active = (await status()).activeCommand;
				if (active?.command === action && active.elapsedMs >= 120) break;
				assert(performance.now() < end, `${action} did not start`);
				await Bun.sleep(25);
			}
		} finally {
			waiting.kill("SIGKILL");
			await waiting.exited;
		}
		assert.equal(
			await run(
				...pendingTab,
				"--timeout",
				"2500",
				"eval",
				'document.querySelector("#delayed").disabled=false; new Promise(resolve => setTimeout(()=>resolve(window.hits), 750))',
			),
			"0",
		);
	}
	await run(...pendingTab, "eval", "document.body.replaceChildren(); true");
	await assertAvailable();
	console.log(
		"PASS: disconnected click and dblclick cannot activate a subsequently enabled button",
	);
	const hold = JSON.parse(
		await run("--json", ...scope, "--tab", "stuck", "keydown", "Shift"),
	).data.inputHold;
	await timeout(
		"--tab",
		"stuck",
		"--input-hold",
		hold,
		"eval",
		"new Promise(()=>{})",
	);
	await assertAvailable();
	await timeout("--tab", "stuck", "eval", "new Promise(()=>{})");
	await assertAvailable();
	// A rate-limited crawl uses an exclusive scratch page. The original
	// tabs must be available before the next ten-second interval elapses.
	const report = join(scratch, "cancelled-crawl.json");
	const limited = await command([
		"--json",
		...scope,
		"--timeout",
		"2500",
		"crawl",
		new URL("/slow-crawl", fixtureUrl).href,
		"--rate-limit",
		"0.1",
		"--out",
		report,
	]);
	assert.equal(JSON.parse(limited.out).error.code, "COMMAND_OUTCOME_UNKNOWN");
	await assertAvailable();
	assert(!existsSync(report));
	await timeout("run-code", "await new Promise(()=>{})");
	await assertAvailable();
	await timeout(
		"run-code",
		"const end = performance.now()+25000;while(performance.now()<end){}",
	);
	await assertAvailable();
	await timeout(
		"run-code",
		'page.on("console", msg => msg.type()); await page.locator("#never").click({timeout:10000})',
	);
	await run(
		...scope,
		"--tab",
		"stuck",
		"--timeout",
		"1500",
		"eval",
		'console.log("late")',
	);
	await assertAvailable();
	const scripted = [
		...scope,
		"--tab",
		"healthy",
		"--timeout",
		"2500",
		"run-code",
	];
	assert.equal(
		await run(
			...scripted,
			`self.postMessage(null);
		const tab = await page.context().newPage();
		await tab.setContent("<title>temporary</title>");
		const title = await tab.title();
		await tab.close();
		try { await page.locator("#missing").click({timeout:100}) }
		catch(e) {return title + ":" + e.name}`,
		),
		"temporary:TimeoutError",
	);
	await assertAvailable();
	const thrown = await command([
		"--json",
		...scripted,
		`page.once("request", () => {throw Error("fixture listener failed")});
		await page.evaluate(() => fetch("/event")); await new Promise(()=>{})`,
	]);
	assert.equal(JSON.parse(thrown.out).error.code, "COMMAND_FAILED", thrown.out);
	assert.match(thrown.out, /fixture listener failed/);
	await assertAvailable();
	await timeout(
		"--tab",
		"healthy",
		"run-code",
		`
		await page.route("**/held", async () => {
			await page.evaluate(() => window.intercepted = true);
			await new Promise(()=>{});
		});
		await page.evaluate(()=>{window.held=fetch("/held",{method:"POST"}).then(r=>r.status,()=>"aborted")});
		await new Promise(()=>{});
	`,
	);
	assert.deepEqual(
		JSON.parse(
			await run(
				"--json",
				...scripted,
				'await page.evaluate(async()=>[window.intercepted,await window.held,(await fetch("/held",{method:"POST"})).status])',
			),
		).data,
		[true, "aborted", 200],
	);
	assert.equal(heldWrites, 1, "only the new request should reach the server");
	await assertAvailable();
	// Hold the renderer without a busy loop. Each read must start and time out
	// independently while Chrome is still waiting for the same response.
	const entered = Promise.withResolvers<void>();
	const unblock = Promise.withResolvers<void>();
	drainResponse = async () => {
		entered.resolve();
		await unblock.promise;
		return new Response("resumed");
	};
	const healthy = ["--tab", "healthy"];
	// Hold a real request open until the other tab has completed its reports.
	// Queue expiry or the first page timing out cannot satisfy this check.
	const waiting = command([
		"--json",
		...scope,
		...healthy,
		"--timeout",
		"15000",
		"eval",
		'fetch("/drain").then(r=>r.text())',
	]);
	try {
		await withTimeout(() => entered.promise, 5000);
		const other = ["--json", ...scope, "--tab", "stuck", "--timeout", "5000"];
		await Promise.all(
			[
				["a11y", "audit"],
				["seo", "--score"],
				["video", "status"],
				["screenshot", "list"],
				["screenshot", "count"],
				["trace", "list"],
				["video", "list"],
				["vrt", "list"],
				["title"],
			].map((args) => run(...other, ...args)),
		);
		const live = await status();
		assert.equal(live.running.length, 1);
		assert.equal(live.running[0].command, "eval");
		assert.equal(live.queued.count, 0);
		assert.equal(live.pid, pid);
	} finally {
		unblock.resolve();
		drainResponse = undefined;
	}
	const completed = await waiting;
	assert.equal(completed.code, 0, completed.out);
	assert.equal(JSON.parse(completed.out).data.text, "resumed");
	const conflicting = await command([
		"--json",
		...scope,
		...healthy,
		"seo",
		fixtureUrl,
	]);
	assert.equal(conflicting.code, 2, conflicting.out);
	assert.equal(JSON.parse(conflicting.out).error.code, "INVALID_ARGUMENTS");
	await run(...scope, ...healthy, "seo");
	await run(...scope, "seo", fixtureUrl);
	await assertAvailable();
	const rendererEntered = Promise.withResolvers<void>();
	const resumeRenderer = Promise.withResolvers<void>();
	drainResponse = async () => {
		rendererEntered.resolve();
		await resumeRenderer.promise;
		return new Response("resumed");
	};
	try {
		await timeout(
			...healthy,
			"eval",
			'(()=>{const xhr=new XMLHttpRequest();xhr.open("GET","/drain",false);xhr.send();window.afterRead=xhr.responseText})()',
		);
		await withTimeout(() => rendererEntered.promise, 5_000);
		await timeout(...healthy, "title");
		await timeout(...healthy, "snapshot");
		await timeout(...healthy, "storage", "local", "get", "missing");
		// The driver now times out locator polls even while the renderer is
		// blocked, so wait reports its condition deadline before the daemon's.
		await expectTimeout("WAIT_TIMEOUT", 500, ...healthy, "wait", "#run-check");
		// The renderer stays blocked through both the metrics write and rollback.
		// Another tab must be able to read and commit a new default before release.
		await timeout(...healthy, "viewport", "set", "1920x1200");
		const other = [...scope, "--tab", "stuck", "--timeout", "3000"];
		assert.equal(await run(...other, "title"), "");
		await run(...other, "viewport", "set", "1024x768");
		assert.equal(await run(...scope, "--tab", "stuck", "title"), "");
	} finally {
		resumeRenderer.resolve();
		drainResponse = undefined;
	}
	assert.equal(
		await run(...scope, ...healthy, "eval", "window.afterRead"),
		"resumed",
	);
	const display = JSON.parse(
		await run("--json", ...scope, ...healthy, "viewport", "get"),
	).data;
	assert.equal(display.defaults.width, 1024);
	assert.notEqual(display.applied.width, 1920);
	await assertAvailable();
	const invalid = join(scratch, "invalid.ts");
	await Bun.write(invalid, "export default () => 42n;");
	for (const args of [
		["run-code", "--filename", invalid],
		["run-code", "({ count: 42n })"],
	]) {
		const value = await command(["--json", ...scope, ...args]);
		assert.equal(JSON.parse(value.out).error.code, "INVALID_COMMAND_RESULT");
	}
	await assertAvailable();
	// Start both locators before a round trip, so the worker cannot exit
	// before it has sent them. Only the next document has matching controls.
	const marker = join(scratch, "script-actions");
	const target = `data:text/html,${encodeURIComponent(
		'<button id="save" onclick="this.textContent=1">0</button><input id="name">',
	)}`;
	const actionMs = 3000;
	const pending = `const actions = Promise.all([
		page.locator("#save").click({timeout: ${actionMs}}),
		page.locator("#name").fill("Alice", {timeout: ${actionMs}})
	]);
	await page.title();`;
	const waitForActions = `${pending} await Bun.write(${JSON.stringify(marker)}, "sent"); await actions;`;
	const values =
		'document.querySelector("#save").textContent + ":" + document.querySelector("#name").value';
	const assertNoLateInput = async () => {
		await run(...pendingTab, "goto", target);
		// Observe through both locator deadlines. A failed navigation or a
		// stalled renderer must not count as evidence that the page is clean.
		await expectTimeout(
			"WAIT_TIMEOUT",
			actionMs + 500,
			"--tab",
			"stuck",
			"wait",
			"--fn",
			`(${values}) !== "0:"`,
		);
		assert.equal(await run(...pendingTab, "eval", values), "0:");
		await run(...pendingTab, "goto", "about:blank");
	};
	await expectTimeout(
		"COMMAND_OUTCOME_UNKNOWN",
		1200,
		"--tab",
		"stuck",
		"run-code",
		waitForActions,
	);
	assert.equal(await readFile(marker, "utf8"), "sent");
	await rm(marker);
	await assertNoLateInput();
	const client = Bun.spawn(
		[binary, ...pendingTab, "--timeout", "20000", "run-code", waitForActions],
		{ env, stdout: "ignore", stderr: "ignore" },
	);
	try {
		const end = performance.now() + 5000;
		while (!existsSync(marker)) {
			assert(performance.now() < end, "client did not enter worker");
			await Bun.sleep(20);
		}
		assert.equal(client.exitCode, null);
	} finally {
		client.kill("SIGKILL");
		await client.exited;
	}
	await assertNoLateInput();
	// A script can also return without awaiting its outstanding work.
	await run(...pendingTab, "run-code", `${pending} return true;`);
	await assertNoLateInput();
	// A live script can deliberately wait for controls across a navigation.
	await run(
		...pendingTab,
		"run-code",
		`${pending} await page.goto(${JSON.stringify(target)}); await actions;`,
	);
	assert.equal(await run(...pendingTab, "eval", values), "1:Alice");
	await run(...pendingTab, "goto", "about:blank");
	await assertAvailable();
	console.log(
		"PASS: pending script clicks and fills cannot cross invocation boundaries",
	);
	// Kill only the client after Chrome has opened the dialog. The worker
	// must never issue its second evaluate, even when the user answers later.
	const stuck = [...scope, "--tab", "stuck"];
	const statusDialog = async () =>
		JSON.parse(await run("--json", ...stuck, "dialog", "status")).data;
	const modalClient = Bun.spawn(
		[
			binary,
			...stuck,
			"--timeout",
			"20000",
			"run-code",
			`await page.bringToFront();
		await page.evaluate(() => { window.original = true; alert("Disconnected") });
		await page.evaluate(() => { window.resumed = true });`,
		],
		{ env, stdout: "ignore", stderr: "ignore" },
	);
	let dialogId: string;
	try {
		const end = performance.now() + 5000;
		let pending = await statusDialog();
		while (!pending.waitingForDialog) {
			assert(performance.now() < end, "script did not open the dialog");
			pending = await statusDialog();
		}
		assert.equal(pending.message, "Disconnected");
		dialogId = pending.dialogId;
	} finally {
		modalClient.kill("SIGKILL");
		await modalClient.exited;
	}
	for (const args of [
		["eval", "window.blocked = true"],
		["snapshot"],
		["run-code", "await page.title()"],
	]) {
		const result = await command([
			"--json",
			...stuck,
			"--timeout",
			"650",
			...args,
		]);
		const failure = JSON.parse(result.out).error;
		assert.equal(failure?.code, "DIALOG_OPEN", result.out);
		assert.match(failure.message, /dialog accept.*dialog dismiss/);
		assert(failure.message.includes(dialogId));
		assert(failure.message.includes(original[1]));
	}
	assert.equal((await statusDialog()).dialogId, dialogId);
	assert.equal(await run(...scope, "--tab", "healthy", "title"), "Smoke ready");
	await run(...stuck, "dialog", "dismiss", "--dialog-id", dialogId);
	await assertAvailable();
	assert.deepEqual(
		JSON.parse(
			await run(
				"--json",
				...stuck,
				"eval",
				"[window.original, !!window.resumed, !!window.blocked]",
			),
		).data,
		[true, false, false],
	);
	await timeout(
		"--tab",
		"stuck",
		"run-code",
		'await page.evaluate(() => confirm("Timed out"))',
	);
	assert.equal((await statusDialog()).message, "Timed out");
	await run(...stuck, "dialog", "accept");
	await assertAvailable();
	await run("session", "stop", name);
	console.log(
		"PASS: script timeout and disconnect preserve pending dialogs, the session and both tabs",
	);
}

async function checkNamedTabs(fixtureUrl: string) {
	const name = "named-tabs";
	sessions.add(name);
	const scope = ["--session", name];
	const accountUrl = new URL("/account", fixtureUrl).href;
	const notesUrl = new URL("/notes", fixtureUrl).href;
	const listTabs = async () =>
		JSON.parse(await run("--json", ...scope, "tab", "list")).data as Array<{
			tabId: string;
			name?: string;
			url: string;
			active: boolean;
		}>;

	await run(
		"session",
		"start",
		name,
		"--url",
		new URL("/test-login", fixtureUrl).href,
	);
	await run(...scope, "tab", "rename", "account");
	await run(...scope, "tab", "new", accountUrl, "--name", "codem");
	const [account, codem] = await listTabs();
	assert.ok(account && codem);
	assert.equal(await run(...scope, "--tab", "codem", "title"), "Signed in");
	await run(...scope, "--tab", "account", "tab", "switch");
	const duplicate = await command([
		"--json",
		...scope,
		"tab",
		"new",
		notesUrl,
		"--name",
		"account",
	]);
	assert.equal(JSON.parse(duplicate.out).error.code, "TAB_NAME_TAKEN");
	assert.equal((await listTabs()).length, 2);
	assert.equal(
		(await listTabs()).find(({ active }) => active)?.tabId,
		account.tabId,
	);

	await run(...scope, "--tab", "codem", "tab", "rename", "chat");
	await run(...scope, "--tab", "chat", "goto", notesUrl);
	const saved = await listTabs();
	await run("session", "stop", name);
	await run("session", "start", name);
	assert.deepEqual(await listTabs(), saved);
	assert.equal(await run(...scope, "title"), "Signed in");
	assert.equal(await run(...scope, "--tab", "chat", "url"), notesUrl);
	assert.equal(await run(...scope, "--tab", codem.tabId, "url"), notesUrl);
	await run(...scope, "--tab", "chat", "tab", "close");
	await run(...scope, "tab", "new", accountUrl, "--name", "chat");
	const closed = await command([
		"--json",
		...scope,
		"--tab",
		codem.tabId,
		"url",
	]);
	assert.equal(JSON.parse(closed.out).error.code, "TAB_GONE");
	const renamed = await command(["--json", ...scope, "--tab", "codem", "url"]);
	assert.equal(JSON.parse(renamed.out).error.code, "TAB_NOT_FOUND");
	assert.equal(await run(...scope, "--tab", "chat", "title"), "Signed in");
	await run(...scope, "--tab", "account", "tab", "close");
	await run(...scope, "--tab", "chat", "tab", "close");
	assert.deepEqual(await listTabs(), []);
	assert.match(await run(...scope, "video", "status"), /No video recording/);
	await run("session", "stop", name);
	await run("session", "start", name);
	assert.deepEqual(await listTabs(), []);
	await run(...scope, "tab", "new", accountUrl, "--name", "chat");
	assert.equal(await run(...scope, "--tab", "chat", "title"), "Signed in");
	console.log(
		"PASS: named tabs share sign-in, preserve IDs and selection, and restore an empty checkpoint",
	);
}

async function checkPageResources(url: string) {
	const name = "page-resources";
	sessions.add(name);
	const scope = ["--session", name];
	const first = [...scope, "--tab", "first"];
	const second = [...scope, "--tab", "second"];
	const pageUrl = new URL("/page-resources", url).href;
	const otherUrl = new URL("/another-page", url).href;
	const fetchMock =
		'fetch("/mock-response").then((response) => response.text())';
	await run("session", "start", name, "--url", pageUrl);
	await run(...scope, "tab", "rename", "first");
	await run(
		...first,
		"intercept",
		"add",
		"**/mock-response",
		"--body",
		"first tab",
	);
	assert.equal(await run(...first, "eval", fetchMock), "first tab");
	await run(...first, "click", "--name", "Run check");
	await run(...scope, "tab", "new", otherUrl, "--name", "second");
	assert.notEqual(await run(...second, "eval", fetchMock), "first tab");
	await run(...second, "click", "--name", "Run check");
	assert.equal(await run(...scope, "url"), otherUrl);
	await run(...first, "intercept", "remove", "**/mock-response");
	assert.notEqual(await run(...first, "eval", fetchMock), "first tab");
	assert.equal(await run(...first, "url"), pageUrl);
	await run("session", "stop", name);
	console.log("PASS: request intercepts belong to their original tab");
}

async function checkTabExecution() {
	const name = "tab-execution";
	sessions.add(name);
	const scope = ["--session", name];
	const pluginId = "tab-fixture";
	const plugin = ["plugin", pluginId];
	const sessionLabel = [...plugin, "label"];
	const gates = new Map<
		string,
		{
			entered: PromiseWithResolvers<void>;
			release: PromiseWithResolvers<void>;
			cancelled?: PromiseWithResolvers<void>;
		}
	>();
	const requests: ReturnType<typeof command>[] = [];
	const site = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const { pathname } = new URL(request.url);
			if (pathname === "/tab-data") return new Response("origin");
			const gate = gates.get(pathname);
			if (request.method === "POST" && gate?.cancelled) {
				gate.cancelled.resolve();
				return new Response(null, { status: 204 });
			}
			if (gate) {
				gate.entered.resolve();
				await gate.release.promise;
				return new Response("released");
			}
			return new Response(
				`<title>Ready</title>
				<button onclick="document.title = 'Clicked'">Finish</button>
				<button id="prompt" onclick="document.title = 'Tab prompt'">Ask</button>`,
				{ headers: { "Content-Type": "text/html;charset=utf-8" } },
			);
		},
	});

	function gatedCommand(path: string, args: string[]) {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const cancelled = Promise.withResolvers<void>();
		gates.set(path, { entered, release, cancelled });
		const result = command(["--json", ...args]);
		requests.push(result);
		return {
			started: Promise.race([
				entered.promise,
				result.then((receipt) => assert.fail(JSON.stringify(receipt))),
			]),
			cancelled: cancelled.promise,
			release: release.resolve,
			result,
		};
	}

	function hold(
		target: string[],
		label: string,
		timeout = "15000",
		guarded = false,
	) {
		const path = `/hold/${encodeURIComponent(label)}`;
		return gatedCommand(path, [
			...target,
			"--timeout",
			timeout,
			...plugin,
			"hold",
			new URL(path, site.url).href,
			label,
			...(guarded ? ["--guarded"] : []),
		]);
	}

	try {
		const entry = join(scratch, "tab-fixture.ts");
		await writeFile(
			entry,
			`import { definePlugin, z } from ${sdkImport};
			export default definePlugin({
				name: ${JSON.stringify(pluginId)}, version: "0.1.0",
				optionsSchema: z.object({ label: z.string().default("tab fixture") }),
				create({ command }) {
					let savedPage;
					return { commands: [
						command.page({
							name: "outside", summary: "Wait outside the driver and attempt a late write",
							args: z.object({ url: z.string() }),
							async run({ page, input, execution }) {
								execution.signal.onabort = async () => { throw new Error("async abort callback"); };
								execution.signal.addEventListener("abort", (event) => {
									event.stopImmediatePropagation();
									throw new Error("sync abort callback");
								});
								await fetch(input.url);
								try { await page.evaluate(() => document.title = "leaked"); }
								finally { await fetch(input.url, { method: "POST" }); }
							},
						}),
						command.page({
							name: "hold", summary: "Wait inside the selected tab",
							args: z.object({ url: z.string(), title: z.string() }),
							flags: z.object({ guarded: z.boolean().default(false) }),
							async run({ page, input, execution }) {
								execution.signal.addEventListener("abort", () => {
									void fetch(input.url, { method: "POST" }).catch(console.error);
								}, { once: true });
								await page.evaluate(async (url) => { await fetch(url); }, input.url);
								if (input.guarded) execution.signal.throwIfAborted();
								await page.evaluate((title) => { document.title = title; }, input.title);
								return input.title;
							},
						}),
						command.page({
							name: "title", summary: "Read the selected title",
							run: ({ page }) => page.title(),
						}),
						command.page({
							name: "double", summary: "Double click without another page call",
							run: ({ page }) => page.mouse.dblclick(20, 20),
						}),
						command.page({
							name:"probe",summary:"Click in the original page coordinate system",
       async run({page}){await page.mouse.click(20,20);return page.evaluate(()=>document.getElementById("probe").dataset.clicked);},
      }),
      command.page({
       name: "remember", summary: "Remember this page",
							run: ({ page }) => { savedPage = page; },
						}),
						command.page({
							name: "remembered", summary: "Try the remembered page",
							run: () => savedPage.title(),
						}),
						command.page({
							name: "detach", summary: "Drop a browser promise",
							args: z.object({ url: z.string() }),
							run({ page, input }) {
								void page.evaluate(async (url) => {
									await fetch(url);
									document.title = "Detached call settled";
								}, input.url);
								return "issued";
							},
						}),
						command.session({
							name: "label", summary: "Read the session label",
							run: ({ config }) => config.current.label,
						}),
					] };
				},
			});`,
		);
		await run(
			"session",
			"start",
			name,
			"--config",
			await writeConfigFile(
				JSON.stringify({
					session: { startUrl: site.url.href },
					plugins: [{ id: pluginId, entry }],
				}),
			),
		);
		await run(...scope, "tab", "rename", "codem");
		await run(...scope, "tab", "new", site.url.href, "--name", "wbs");
		const [firstTab, secondTab] = JSON.parse(
			await run("--json", ...scope, "tab", "list"),
		).data;
		const left = [...scope, "--tab", "codem"];
		const right = [...scope, "--tab", "wbs"];
		await run(...scope, "--tab", firstTab.tabId, "tab", "switch");
		await checkPluginFrames({ run, command }, left, right, plugin);
		const first = hold(left, "first finished");
		await first.started;
		const { data: snapshot } = JSON.parse(
			await run("--json", ...right, "--timeout", "2500", "snapshot", "-i"),
		);
		const finish = snapshotRefs(snapshot.nodes).find(
			({ name }: { name: string }) => name === "Finish",
		);
		assert(finish?.ref);
		await run(...right, ...plugin, "remember");
		await run(
			...right,
			"--timeout",
			"2500",
			"--snapshot-id",
			snapshot.snapshotId,
			"click",
			finish.ref,
		);
		assert.equal(
			JSON.parse(await run(...right, "--timeout", "2500", ...plugin, "title")),
			"Clicked",
		);
		const refreshed = JSON.parse(
			await run("--json", ...right, "snapshot", "-i"),
		).data;
		const refreshedFinish = snapshotRefs(refreshed.nodes).find(
			({ name }) => name === "Finish",
		);
		assert(refreshedFinish?.ref);
		const pageCall = hold(right, "Clicked");
		await pageCall.started;
		pageCall.release();
		assert.equal((await pageCall.result).code, 0);
		const stale = await command([
			"--json",
			...right,
			"--snapshot-id",
			refreshed.snapshotId,
			"click",
			refreshedFinish.ref,
		]);
		assert.equal(JSON.parse(stale.out).error.code, "STALE_REF");
		const queued = await command([
			"--json",
			...scope,
			"--timeout",
			"400",
			...plugin,
			"title",
		]);
		assert.equal(JSON.parse(queued.out).error.code, "COMMAND_NOT_STARTED");
		const exclusive = await command([
			"--json",
			...scope,
			"--timeout",
			"400",
			...sessionLabel,
		]);
		assert.equal(JSON.parse(exclusive.out).error.code, "COMMAND_NOT_STARTED");
		first.release();
		assert.equal((await first.result).code, 0);

		assert.equal(await run(...scope, "title"), "first finished");
		assert.equal(
			JSON.parse(await run(...scope, ...sessionLabel)),
			"tab fixture",
		);

		const cleanup = hold(left, "cleanup finished", "4000");
		await cleanup.started;
		const timeout = await cleanup.result;
		assert.equal(JSON.parse(timeout.out).error.code, "COMMAND_OUTCOME_UNKNOWN");
		// The old driver call is still waiting for its HTTP reply. The plugin
		// has already lost dispatch authority, so both tabs can be used.
		assert.equal(
			await run(...left, "--timeout", "1500", "title"),
			"first finished",
		);
		assert.equal(await run(...right, "title"), "Clicked");
		cleanup.release();
		assert.equal(await run(...scope, "title"), "first finished");

		const outside = gatedCommand("/outside", [
			...left,
			"--timeout",
			"1200",
			...plugin,
			"outside",
			new URL("/outside", site.url).href,
		]);
		await outside.started;
		assert.equal(
			JSON.parse((await outside.result).out).error.code,
			"COMMAND_OUTCOME_UNKNOWN",
		);
		try {
			assert.equal(
				await run(...left, "--timeout", "1500", "title"),
				"first finished",
			);
		} finally {
			outside.release();
		}
		await withTimeout(() => outside.cancelled, 5000);
		assert.equal(await run(...left, "title"), "first finished");

		const guarded = hold(left, "Ran after deadline", "2500", true);
		await guarded.started;
		assert.equal(
			JSON.parse((await guarded.result).out).error.code,
			"COMMAND_OUTCOME_UNKNOWN",
		);
		guarded.release();
		assert.equal(await run(...left, "title"), "first finished");

		await run(...left, ...plugin, "remember");
		const wrongPage = await command([
			"--json",
			...right,
			...plugin,
			"remembered",
		]);
		assert.equal(
			JSON.parse(wrongPage.out).error.code,
			"BROWSER_OPERATION_SCOPE",
		);
		assert.equal(
			JSON.parse(await run(...left, ...plugin, "remembered")),
			"first finished",
		);
		const detached = gatedCommand("/detached", [
			...left,
			...plugin,
			"detach",
			new URL("/detached", site.url).href,
		]);
		await detached.started;
		const blocked = await command([
			"--json",
			...left,
			"--timeout",
			"400",
			"title",
		]);
		assert.equal(JSON.parse(blocked.out).error.code, "COMMAND_NOT_STARTED");
		assert.equal(await run(...right, "title"), "Clicked");
		detached.release();
		assert.equal((await detached.result).code, 0);
		assert.equal(await run(...left, "title"), "Detached call settled");

		await run(...right, "dialog", "auto-dismiss");
		await run(...left, "click", "#prompt");
		const waiting = JSON.parse(
			await run(
				"--json",
				...left,
				"--timeout",
				"15000",
				"eval",
				'document.title = prompt(document.title) ?? "Dismissed"',
			),
		).data;
		assert.equal(waiting.type, "prompt");
		assert.equal(waiting.waitingForDialog, true);
		assert.equal(waiting.message, "Tab prompt");
		assert.ok(waiting.actionId && waiting.dialogId);
		assert.match(
			await run(...left, "dialog", "status"),
			/Pending prompt dialog: "Tab prompt"/,
		);
		assert.equal(
			await run(...right, "dialog", "status"),
			"No pending dialog. Auto-mode: dismiss",
		);
		const switchTab = await command([
			"--json",
			...scope,
			"--timeout",
			"400",
			"--tab",
			secondTab.tabId,
			"tab",
			"switch",
		]);
		assert.equal(JSON.parse(switchTab.out).error.code, "COMMAND_NOT_STARTED");
		const otherTab = await command(["--json", ...right, "dialog", "accept"]);
		assert.notEqual(otherTab.code, 0, otherTab.out);
		assert.match(JSON.parse(otherTab.out).error.message, /No pending dialog/);
		const promptResult = JSON.parse(
			await run(
				"--json",
				...left,
				"dialog",
				"accept",
				"From own tab",
				"--dialog-id",
				waiting.dialogId,
			),
		).data;
		assert.equal(promptResult.action.id, waiting.actionId);
		assert.equal(promptResult.action.status, "completed");
		assert.equal(await run(...left, "title"), "From own tab");
		assert.equal(await run(...scope, "title"), "From own tab");
		const abandoned = await command([
			"--json",
			...left,
			"--timeout",
			"1000",
			"eval",
			'document.title = confirm("Wait for answer") ? "Accepted" : "Timed-out dialog dismissed"',
		]);
		const abandonedWait = JSON.parse(abandoned.out).data;
		assert.equal(abandonedWait.waitingForDialog, true);
		// Page commands reject an open dialog at tab selection. Wait for the
		// initiating action to time out before inspecting its effect on the page.
		const readOutcome = async () =>
			JSON.parse(
				await run(
					"--json",
					...left,
					"dialog",
					"status",
					"--action-id",
					abandonedWait.actionId,
				),
			).data;
		const outcomeDeadline = performance.now() + 5000;
		let outcome = await readOutcome();
		while (outcome.waitingForDialog || outcome.status === "running") {
			assert(
				performance.now() < outcomeDeadline,
				"Unanswered confirmation did not time out",
			);
			await Bun.sleep(25);
			outcome = await readOutcome();
		}
		assert.equal(outcome.status, "unknown");
		assert.equal(outcome.code, "COMMAND_OUTCOME_UNKNOWN");
		assert.equal(await run(...left, "title"), "Timed-out dialog dismissed");

		const script = join(scratch, "cross-tab-dialog.ts");
		await Bun.write(
			script,
			`export default async ({ context, page }) => {
			const other = context.pages().find(candidate => candidate !== page);
			return other.evaluate(() => { document.title = prompt("Cross-tab prompt") ?? "Dismissed"; });
		};`,
		);
		await run(...right, "dialog", "auto-off");
		const crossTab = command([
			...left,
			"--timeout",
			"8000",
			"run-code",
			"--filename",
			script,
		]);
		requests.push(crossTab);
		const crossDeadline = performance.now() + 5000;
		while (
			!(await run(...right, "dialog", "status")).includes("Cross-tab prompt")
		) {
			assert(
				performance.now() < crossDeadline,
				"Cross-tab prompt did not appear",
			);
			await Bun.sleep(25);
		}
		const blockedSwitch = await command([
			"--json",
			...scope,
			"--timeout",
			"400",
			"--tab",
			"wbs",
			"tab",
			"switch",
		]);
		assert.equal(
			JSON.parse(blockedSwitch.out).error.code,
			"COMMAND_NOT_STARTED",
		);
		await run(...right, "dialog", "accept", "Answered by WBS");
		assert.equal((await crossTab).code, 0);
		assert.equal(await run(...right, "title"), "Answered by WBS");

		const idleEntered = Promise.withResolvers<void>();
		const idleRelease = Promise.withResolvers<void>();
		gates.set("/idle-dialog", { entered: idleEntered, release: idleRelease });
		await run(
			...right,
			"eval",
			'void fetch("/idle-dialog").then(() => alert("Idle WBS dialog"))',
		);
		await idleEntered.promise;
		idleRelease.resolve();
		const idleDeadline = performance.now() + 5_000;
		while (
			!(await run(...right, "dialog", "status")).includes("Idle WBS dialog")
		) {
			assert(
				performance.now() < idleDeadline,
				"Idle WBS dialog did not appear",
			);
			await Bun.sleep(25);
		}
		assert.equal(
			await run(...scope, "trace", "status"),
			"No trace recording active.",
		);
		assert.equal(await run(...left, "title"), "Timed-out dialog dismissed");
		await run(...left, "--timeout", "2000", "title");
		assert.match(await run(...right, "dialog", "status"), /Idle WBS dialog/);
		const blockedTitle = await command([
			"--json",
			...right,
			"--timeout",
			"2000",
			"title",
		]);
		assert.notEqual(blockedTitle.code, 0, blockedTitle.out);
		assert.match(
			blockedTitle.out,
			/DIALOG_OPEN|dialog accept/,
			blockedTitle.out,
		);
		assert.equal(await run(...left, "title"), "Timed-out dialog dismissed");
		await run(...right, "dialog", "dismiss");
		await run(...right, "title");
		console.log(
			"PASS: trace status and unrelated commands leave idle dialogs with their page",
		);

		const nextNavigation = Promise.withResolvers<void>();
		const nextRelease = Promise.withResolvers<void>();
		nextRelease.resolve();
		gates.set("/comparison-next", {
			entered: nextNavigation,
			release: nextRelease,
		});
		let nextRequested = false;
		void nextNavigation.promise.then(() => {
			nextRequested = true;
		});
		const comparison = gatedCommand("/comparison-first", [
			...scope,
			"--timeout",
			"3000",
			"diff",
			"url",
			new URL("/comparison-first", site.url).href,
			new URL("/comparison-next", site.url).href,
		]);
		await comparison.started;
		const failure = await comparison.result;
		comparison.release();
		assert.notEqual(failure.code, 0);
		assert.match(failure.out, /COMMAND_OUTCOME_UNKNOWN|timeout|timed out/i);
		const afterComparison = JSON.parse(
			await run("--json", ...scope, "tab", "list"),
		).data;
		assert.deepEqual(
			afterComparison.map(({ name }: { name: string }) => name),
			["codem", "wbs"],
		);
		assert.equal(
			await run(...scope, "run-code", "page.context().pages().length"),
			"2",
		);
		assert.equal(nextRequested, false);
		console.log(
			"PASS: URL comparison releases its scratch page after timeout without dispatching another navigation",
		);

		const pattern = "**/tab-data";
		const addIntercept = (target: string[], body: string) =>
			run(...target, "intercept", "add", pattern, "--body", body);
		const fetchBody = (target: string[]) =>
			run(
				...target,
				"eval",
				"fetch('/tab-data').then(response => response.text())",
			);
		await addIntercept(left, "Mocked in first tab");
		assert.equal(
			await run(...right, "intercept", "list"),
			"No intercept rules.",
		);
		assert.equal(await fetchBody(right), "origin");
		await addIntercept(right, "Mocked in second tab");
		assert.deepEqual(await Promise.all([fetchBody(left), fetchBody(right)]), [
			"Mocked in first tab",
			"Mocked in second tab",
		]);
		await run(...left, "intercept", "clear");
		assert.deepEqual(await Promise.all([fetchBody(left), fetchBody(right)]), [
			"origin",
			"Mocked in second tab",
		]);

		const instance = await daemonEndpoint(name);
		const auth = instance.token;
		const leftOnStop = hold(left, "stopped codem");
		const rightOnStop = hold(right, "stopped wbs");
		await Promise.all([leftOnStop.started, rightOnStop.started]);
		const stopping = command(["--json", "session", "stop", name]);
		requests.push(stopping);
		// The stop CLI may still be starting. Observe both cancellations while
		// the browser calls are held, then check admission during shutdown.
		const earlyExit = await Promise.race([
			Promise.all([leftOnStop.cancelled, rightOnStop.cancelled]).then(
				() => undefined,
			),
			stopping,
			leftOnStop.result,
			rightOnStop.result,
		]);
		assert.equal(
			earlyExit,
			undefined,
			"A command finished before both tabs received cancellation",
		);
		// Probe the same daemon directly. Booting two extra CLI processes can
		// outlast the bounded drain period on slow runners.
		const query = (command: string) =>
			sendPayload(
				instance.socketPath,
				{ command, token: auth },
				probeTimeoutMs,
			);
		const [probe, status] = await Promise.all([
			query("trace status"),
			query(instanceCommand),
		]);
		assert.equal(probe.ok, false);
		assert.equal(probe.code, "COMMAND_NOT_STARTED");
		assert.ok(status.ok && "data" in status);
		assert.ok(
			status.data &&
				typeof status.data === "object" &&
				"id" in status.data &&
				"pid" in status.data,
		);
		assert.equal(status.data.id, instance.id);
		assert.equal(status.data.pid, instance.pid);
		leftOnStop.release();
		assert.notEqual((await leftOnStop.result).code, 0);
		rightOnStop.release();
		assert.notEqual((await rightOnStop.result).code, 0);
		const stopped = await stopping;
		assert.equal(stopped.code, 0);
		assert.equal(JSON.parse(stopped.out).data.checkpoint, "saved");
	} finally {
		for (const { release } of gates.values()) release.resolve();
		await Promise.allSettled(requests);
		site.stop(true);
	}
	console.log(
		"PASS: page commands overlap across tabs, session commands wait, deadlines release ordinary waits, and tabs own dialogs and intercepts",
	);
}

async function checkTabRestoreAfterOutage() {
	const name = "tab-restore";
	const scope = ["--session", name];
	const serve = (port: number) =>
		Bun.serve({
			hostname: "127.0.0.1",
			port,
			fetch: () =>
				new Response("<title>Restored site</title>", {
					headers: { "Content-Type": "text/html;charset=utf-8" },
				}),
		});
	const site = serve(0);
	const port = site.url.port;
	const original = new URL("/original", site.url).href;
	const replaced = new URL("/replaced", site.url).href;
	const tabs = async () =>
		JSON.parse(await run("--json", ...scope, "tab", "list")).data as Array<{
			tabId: string;
			url: string;
		}>;
	sessions.add(name);
	try {
		await run("session", "start", name, "--url", original);
		await run(...scope, "tab", "new", replaced);
		const [first, second] = await tabs();
		assert.ok(first && second);
		assert.equal(first.url, original);
		assert.equal(second.url, replaced);
		await run("session", "stop", name);
		await site.stop(true);
		await run("session", "start", name);
		assert.notEqual(
			await run(...scope, "--tab", first.tabId, "title"),
			"Restored site",
		);
		await run(...scope, "--tab", second.tabId, "goto", "about:blank");
		await run("session", "stop", name);
		const recovered = serve(Number(port));
		try {
			await run("session", "start", name);
			const [restored, blank] = await tabs();
			assert.ok(restored && blank);
			assert.equal(restored.tabId, first.tabId);
			assert.equal(restored.url, original);
			assert.equal(blank.tabId, second.tabId);
			assert.equal(blank.url, "about:blank");
		} finally {
			await recovered.stop(true);
		}
	} finally {
		await site.stop(true);
	}
	console.log(
		"PASS: failed restores keep tab URLs until successful navigation",
	);
}

async function checkTemplate(url: string) {
	const login = JSON.parse(
		await run("--json", "template", "login", "saved", "--url", url),
	).data;
	assert.equal(login.state, "in_progress");
	sessions.add(login.loginSession);
	await clickCheck("saved", "--draft");
	await run(
		"--draft",
		"saved",
		"eval",
		'document.cookie = "boathook_import=fixture; Max-Age=3600; Path=/"',
	);
	const saved = JSON.parse(
		await run("--json", "template", "save", "saved"),
	).data;
	assert.equal(saved.state, "unchecked");
	const listed = JSON.parse(await run("--json", "template", "list")).data;
	assert.deepEqual(listed, [{ name: "saved", saved, draft: null }]);
	sessions.add("derived");
	const failed = await command([
		"--json",
		"session",
		"start",
		"derived",
		"--template",
		"saved",
		"--config",
		await writeConfigFile('{"login":{"check":"./missing-check.ts"}}'),
	]);
	assert.equal(JSON.parse(failed.out).error.code, "LOGIN_CHECK_NOT_FOUND");
	const failedStatus = await command([
		"--json",
		"session",
		"status",
		"derived",
	]);
	assert.equal(JSON.parse(failedStatus.out).error.code, "SESSION_NOT_FOUND");
	assert(
		!(await Bun.file(
			join(state, "sessions", storageId("derived"), "profile", "Local State"),
		).exists()),
	);
	const chosenUrl = new URL("/chosen", url).href;
	const derived = JSON.parse(
		await run(
			"--json",
			"session",
			"start",
			"derived",
			"--template",
			"saved",
			"--url",
			chosenUrl,
			"--config",
			await writeConfigFile(
				JSON.stringify({
					session: { startUrl: new URL("/configured", url).href },
				}),
			),
		),
	).data;
	assert.equal(derived.templateVersion, saved.version);
	assert.equal(await run("--session", "derived", "title"), "Smoke restored");
	assert.equal(await run("--session", "qb", "title"), "Smoke ready");
	await run("session", "stop", "derived");
	const beforeReseed = Date.now();
	await run("session", "reseed", "derived", "--template", "saved", "--yes");
	const reseeded = JSON.parse(
		await run("--json", "session", "status", "derived"),
	).data;
	assert.ok(Date.parse(reseeded.lastUsedAt) >= beforeReseed);
	await run("session", "start", "derived");
	assert.equal(await run("--session", "derived", "title"), "Smoke restored");
	assert.equal(await run("--session", "derived", "url"), chosenUrl);
	await checkRenames(url, saved.version, chosenUrl);
}

async function checkMultiSiteDraft(url: string) {
	const first = new URL("/account", url);
	const second = new URL(first);
	second.hostname = "localhost";
	assert.notEqual(first.hostname, second.hostname);
	const name = "multi-site";
	const draft = ["--draft", name];
	const ordinary = ["--session", name];
	const login = ["template", "login", name];
	const save = ["template", "save", name];
	const status = ["template", "status", name];
	const data = async (...args: string[]) =>
		JSON.parse(await run("--json", ...args)).data;
	const listed = async () =>
		(await data("template", "list")).find(
			(entry: { name: string }) => entry.name === name,
		);

	const created = await data(...login, "--url", first.href);
	sessions.add(created.loginSession);
	const pending = await data(...status);
	assert.equal(pending.saved, null);
	const initialDraft = {
		loginSession: created.loginSession,
		url: first.href,
		resume: ["boathook", ...login].join(" "),
	};
	assert.deepEqual(pending.draft, { ...initialDraft, state: "in_progress" });
	assert.deepEqual(await listed(), { name, saved: null, draft: initialDraft });
	const early = await command([
		"--json",
		"session",
		"start",
		name,
		"--template",
		name,
	]);
	assert.equal(JSON.parse(early.out).error.code, "TEMPLATE_NOT_SAVED");
	await run(...draft, "goto", new URL("/test-login", first).href);
	assert.equal(await run(...draft, "title"), "Signed in");
	const original = await data(...save);
	assert.equal(original.url, first.href);

	const next = await data(...login, "--url", second.href);
	sessions.add(next.loginSession);
	assert.equal(await run(...draft, "title"), "Guest");
	await run(...draft, "goto", new URL("/test-login", second).href);
	await run(...draft, "tab", "new", first.href);
	assert.equal(await run(...draft, "title"), "Signed in");
	await run("session", "stop", next.loginSession);

	setSettings(state, { language: "zh-CN" });
	try {
		const config = await data(
			"--session",
			next.loginSession,
			"config",
			"inspect",
		);
		assert.equal(config.settings.language.value, "zh-CN");
		const stopped = await data(...status);
		const savedDraft = {
			loginSession: next.loginSession,
			url: second.href,
			resume: initialDraft.resume,
		};
		assert.deepEqual(stopped.draft, { ...savedDraft, state: "stopped" });
		assert.deepEqual(await listed(), {
			name,
			saved: original,
			draft: savedDraft,
		});
		const resumed = await data(...stopped.draft.resume.split(" ").slice(1));
		assert.equal(resumed.loginSession, next.loginSession);
	} finally {
		setSettings(state, {});
	}
	assert.equal(await run(...draft, "url"), first.href);
	assert.equal((await data(...draft, "tab", "list")).length, 2);
	await data(...login, "--url", second.href);
	assert.equal((await data(...draft, "tab", "list")).length, 2);

	sessions.add(name);
	const before = await data("session", "start", name, "--template", name);
	assert.equal(before.templateVersion, original.version);
	assert.equal(before.pendingTemplateDraft, name);
	await run(...ordinary, "goto", second.href);
	assert.equal(await run(...ordinary, "title"), "Guest");
	assert.equal(await run(...draft, "title"), "Signed in");
	const blocked = await command([
		"--json",
		...save,
		"--from-session",
		name,
		"--replace",
	]);
	assert.equal(JSON.parse(blocked.out).error.code, "LOGIN_IN_PROGRESS");
	const withDraft = await data(...status);
	assert.deepEqual(withDraft.saved, original);
	assert.equal(withDraft.draft.loginSession, next.loginSession);

	await run(...draft, "goto", second.href);
	assert.equal(await run(...draft, "title"), "Signed in");
	const rejected = await command([
		"--json",
		...save,
		"--config",
		await writeConfigFile(loginConfig("unseen")),
	]);
	assert.equal(JSON.parse(rejected.out).error.code, "NEEDS_LOGIN");
	const afterRejection = await data(...status);
	assert.equal(afterRejection.saved.version, original.version);
	assert.equal(afterRejection.draft.loginSession, next.loginSession);
	await data(...login);
	const updated = await data(...save);
	assert.equal(updated.url, first.href);
	assert.notEqual(updated.version, original.version);
	assert.equal((await data(...status)).draft, null);
	const fresh = "multi-site-new";
	sessions.add(fresh);
	await run("session", "start", fresh, "--template", name);
	assert.equal(await run("--session", fresh, "url"), first.href);
	assert.equal(await run("--session", fresh, "title"), "Signed in");
	await run("--session", fresh, "tab", "new", second.href);
	assert.equal(await run("--session", fresh, "title"), "Signed in");
	await run(...ordinary, "reload");
	assert.equal(await run(...ordinary, "title"), "Guest");
	await run("session", "stop", fresh);
	await run("session", "stop", name);
	console.log(
		"PASS: two sites keep independent sign-ins across draft resume, save, and session reuse",
	);
}

// Count, order and URLs are immediate. Only cached titles can arrive later.
async function waitForTabTitles(
	session: string,
	expected: { url: string; title?: string }[],
) {
	const urls = expected.map((tab) => tab.url);
	const deadline = performance.now() + 5_000;
	for (;;) {
		const rows: { url: string; title: string | null }[] = JSON.parse(
			await run("--json", "--session", session, "tab", "list"),
		).data;
		assert.deepEqual(
			rows.map((tab) => tab.url),
			urls,
		);
		if (
			expected.every(
				({ title }, i) => title === undefined || rows[i]?.title === title,
			)
		)
			return rows;
		assert(performance.now() < deadline, JSON.stringify(rows));
		await Bun.sleep(50);
	}
}

function waitForFixtureTabs(session: string, urls: string[], title: string) {
	return waitForTabTitles(
		session,
		urls.map((url) => ({ url, title })),
	);
}

async function checkRenames(
	url: string,
	oldVersion: string,
	chosenUrl: string,
) {
	const from = "derived";
	const to = "renamed-session".padEnd(64, "s");
	sessions.add(to);
	const scoped = ["--session", from];
	const newScope = ["--session", to];
	const tabUrl = new URL("/second", url).href;
	await run(...scoped, "tab", "new", tabUrl);
	const tabs = (session: string) =>
		waitForFixtureTabs(session, [chosenUrl, tabUrl], "Smoke restored");
	const originalTabs = await tabs(from);
	const screenshot = await run(...scoped, "screenshot", "take");
	const image = await readFile(screenshot);
	const busy = await command(["--json", "session", "rename", from, to]);
	assert.equal(JSON.parse(busy.out).error.code, "SESSION_BUSY");
	assert.equal(await run(...scoped, "url"), tabUrl);
	const stopped = JSON.parse(await run("--json", "session", "stop", from)).data;
	const conflict = await command(["--json", "session", "rename", from, "qb"]);
	assert.equal(JSON.parse(conflict.out).error.code, "SESSION_EXISTS");
	const renameArgs = ["--json", "session", "rename", from, to];
	const results = await Promise.all([command(renameArgs), command(renameArgs)]);
	assert.deepEqual(results.map(({ code }) => code).sort(), [0, 2]);
	const successful = results.find(({ code }) => code === 0);
	assert(successful);
	const renamed = JSON.parse(successful.out);
	assert.equal(renamed.session, to);
	assert.equal(renamed.data.state, "stopped");
	assert.equal(renamed.data.activeUrl, tabUrl);
	assert.equal(renamed.data.config.revision, stopped.config.revision);
	assert.equal(renamed.data.templateVersion, oldVersion);
	assert.equal((await command(["session", "status", from])).code, 2);
	assert.deepEqual(
		await readFile(
			join(
				state,
				"sessions",
				storageId(to),
				"artifacts",
				"screenshots",
				basename(screenshot),
			),
		),
		image,
	);
	await run("session", "start", to);
	assert.equal(await run(...newScope, "url"), tabUrl);
	assert.equal(await run(...newScope, "title"), "Smoke restored");
	assert.match(
		await run(...newScope, "eval", "document.cookie"),
		/boathook_import=fixture/,
	);
	assert.deepEqual(await tabs(to), originalTabs);

	const current = JSON.parse(
		await run(
			"--json",
			"template",
			"save",
			"saved",
			"--replace",
			"--from-session",
			to,
		),
	).data;
	assert.notEqual(current.version, oldVersion);
	const pending = JSON.parse(
		await run("--json", "template", "login", "saved", "--url", url),
	).data;
	sessions.add(pending.loginSession);
	const beforeCancel = await command([
		"--json",
		"template",
		"rename",
		"saved",
		renamedTemplate,
	]);
	assert.equal(JSON.parse(beforeCancel.out).error.code, "LOGIN_IN_PROGRESS");
	await run("session", "stop", pending.loginSession);
	const pendingSession = await command([
		"--json",
		"session",
		"rename",
		pending.loginSession,
		"renamed-login",
	]);
	assert.equal(JSON.parse(pendingSession.out).error.code, "LOGIN_IN_PROGRESS");
	await run("template", "cancel", "saved");
	const template = JSON.parse(
		await run("--json", "template", "rename", "saved", renamedTemplate),
	).data;
	assert.deepEqual(template, { ...current, name: renamedTemplate });
	assert.equal((await command(["template", "status", "saved"])).code, 2);
	assert.deepEqual(JSON.parse(await run("--json", "template", "list")).data, [
		{ name: renamedTemplate, saved: template, draft: null },
	]);
	const versions = await readdir(join(state, "templates"));
	assert.deepEqual(versions, [current.version]);
	// Existing sessions keep their cloned profile and their original template provenance.
	await run("session", "stop", to);
	await run("session", "start", to);
	assert.equal(await run(...newScope, "title"), "Smoke restored");
	await run("session", "stop", to);
	await run("session", "remove", to, "--yes");
	assert.equal((await command(["session", "status", to])).code, 2);
	sessions.add("renamed-template-derived");
	await run(
		"session",
		"start",
		"renamed-template-derived",
		"--template",
		renamedTemplate,
	);
	assert.match(
		await run(
			"--session",
			"renamed-template-derived",
			"eval",
			"document.cookie",
		),
		/boathook_import=fixture/,
	);
	await run("session", "stop", "renamed-template-derived");
	console.log(
		"PASS: renamed sessions restore profiles and tabs, and renamed templates retain the latest version",
	);
}

function loginConfig(expected = "yes") {
	return JSON.stringify({
		login: { check: "./login-check.ts", input: { expected } },
	});
}

async function checkVerifiedTemplate(url: string) {
	const failed = await command([
		"--json",
		"template",
		"login",
		"verified",
		"--config",
		await writeConfigFile(loginConfig()),
		"--url",
		url,
	]);
	assert.equal(JSON.parse(failed.out).error.code, "LOGIN_CHECK_NOT_FOUND");
	const missing = await command(["--json", "template", "status", "verified"]);
	assert.equal(JSON.parse(missing.out).error.code, "TEMPLATE_NOT_FOUND");
	await writeFile(
		join(scratch, "login-check.ts"),
		`
		export default async ({ page, input }) => ({
			state: await page.evaluate(() => localStorage.clicked) === input.expected && (!input.entry || page.url() === input.entry) ? "ready" : "needs_user_auth"
		});`,
	);

	setSettings(
		state,
		JSON.stringify({
			session: { startUrl: url },
			login: {
				check: relative(state, join(scratch, "login-check.ts")),
				input: { expected: "yes" },
			},
		}),
	);
	const task = JSON.parse(
		await run("--json", "template", "login", "verified"),
	).data;
	setSettings(state, {});
	sessions.add(task.loginSession);
	assert.equal(task.state, "needs_user_auth");
	const save = ["--json", "template", "save", "verified"];
	const pending = await command(save);
	assert.equal(JSON.parse(pending.out).error.code, "NEEDS_LOGIN");
	await run("template", "login", "verified");
	await clickCheck("verified", "--draft");
	assert.equal(
		JSON.parse(await run("--json", "template", "status", "verified")).data.draft
			.state,
		"ready",
	);
	const other = new URL(url);
	other.hostname = "localhost";
	await run("--draft", "verified", "tab", "new", other.href);
	const entry = new URL("/verified-home", url).href;
	const config = JSON.stringify({
		login: { check: "./login-check.ts", input: { expected: "yes", entry } },
	});
	const verified = JSON.parse(
		await run(
			...save,
			"--url",
			entry,
			"--config",
			await writeConfigFile(config),
		),
	).data;
	assert.equal(verified.state, "ready");
	assert.equal(verified.url, entry);
	sessions.add("verified-derived");
	await run(
		"session",
		"start",
		"verified-derived",
		"--template",
		"verified",
		"--config",
		await writeConfigFile(loginConfig()),
	);
	assert.equal(
		await run("--session", "verified-derived", "title"),
		"Smoke restored",
	);
	await run("template", "remove", "verified", "--yes");
	assert.equal(
		await run("--session", "verified-derived", "title"),
		"Smoke restored",
	);
	await run("session", "stop", "verified-derived");
}

async function checkImportedTemplate(url: string) {
	function profilePath(version: string) {
		return join(state, "templates", version);
	}
	const { saved } = JSON.parse(
		await run("--json", "template", "status", renamedTemplate),
	).data;
	const seed = profilePath(saved.version);
	const directory = "chrome profile copy";
	const source = join(scratch, directory);
	const named = "Profile 2";
	await mkdir(join(source, named), { recursive: true });
	await writeFile(join(source, named, "Preferences"), "{}");
	await cp(join(seed, "Default"), join(source, "Default"), { recursive: true });
	await mkdir(join(source, "Default", "Cache"), { recursive: true });
	await writeFile(join(source, "Default", "Cache", "fixture"), "cached");
	const sourceState = JSON.parse(
		await readFile(join(seed, "Local State"), "utf8"),
	);
	const localState = JSON.stringify({
		...sourceState,
		profile: {
			...sourceState.profile,
			last_used: named,
			last_active_profiles: ["Default", named],
		},
	});
	await writeFile(join(source, "Local State"), localState);

	const save = ["template", "save", "imported", "--from", directory];
	for (const [args, expected] of [
		[
			["template", "save", "invalid", "--from", join(directory, "Default")],
			"INVALID_PROFILE",
		],
		[[...save, "--from-session", "qa"], "INVALID_OPTIONS"],
	] as const) {
		const result = await command(["--json", ...args]);
		assert.equal(JSON.parse(result.out).error.code, expected, result.out);
	}
	const withUrl = [...save, "--url", url];
	const { data: imported } = JSON.parse(
		await run(
			"--json",
			...withUrl,
			"--config",
			await writeConfigFile(loginConfig()),
		),
	);
	assert.equal(imported.state, "ready");
	assert.equal(imported.url, url);
	const conflict = await command([
		"--json",
		"template",
		"rename",
		renamedTemplate,
		"imported",
	]);
	assert.equal(JSON.parse(conflict.out).error.code, "TEMPLATE_EXISTS");
	assert.deepEqual(
		JSON.parse(await run("--json", "template", "status", renamedTemplate)).data
			.saved,
		saved,
	);
	const snapshot = profilePath(imported.version);
	assert.deepEqual((await readdir(snapshot)).sort(), [
		"Default",
		"Local State",
	]);
	const files = await readdir(join(snapshot, "Default"));
	assert(files.includes("Local Storage"));
	assert(!files.includes("Cache"));
	assert(!files.includes("History"));
	assert.equal(await readFile(join(source, "Local State"), "utf8"), localState);

	const session = "imported-derived";
	sessions.add(session);
	await run("session", "start", session, "--template", "imported");
	assert.equal(await run("--session", session, "url"), url);
	assert.equal(await run("--session", session, "title"), "Smoke restored");
	assert.match(
		await run("--session", session, "eval", "document.cookie"),
		/boathook_import=fixture/,
	);
	const authFile = join(scratch, "auth state");
	await run(
		"--session",
		session,
		"eval",
		'document.cookie = "test_login=yes; Path=/"',
	);
	await run("--session", session, "auth-state", "save", authFile);
	await run("session", "stop", session);
	await checkAuthStateTemplate(authFile, new URL("/account", url).href);

	const rejected = await command([
		"--json",
		...withUrl,
		"--replace",
		"--config",
		await writeConfigFile(loginConfig("missing")),
	]);
	assert.equal(JSON.parse(rejected.out).error.code, "NEEDS_LOGIN");
	const { data: current } = JSON.parse(
		await run("--json", "template", "status", "imported"),
	);
	assert.equal(current.saved.version, imported.version);

	const { data: noUrl } = JSON.parse(
		await run("--json", "template", "save", "no-url", "--from", directory),
	);
	assert.equal(noUrl.state, "unchecked");
	assert.equal(noUrl.url, undefined);
	console.log(
		"PASS: Chrome profile import copies Default login files, restores login and the template URL, and keeps the previous template on verification failure",
	);
}

async function checkAuthStateTemplate(file: string, url: string) {
	const save = [
		"--json",
		"template",
		"save",
		"auth",
		"--from",
		file,
		"--url",
		url,
		"--config",
	];
	const saved = JSON.parse(
		await run(...save, await writeConfigFile(loginConfig())),
	).data;
	assert.equal(saved.state, "ready");
	assert.equal(saved.url, url);
	const rejected = await command([
		...save,
		await writeConfigFile(loginConfig("missing")),
		"--replace",
	]);
	assert.equal(JSON.parse(rejected.out).error.code, "NEEDS_LOGIN");
	await rm(file);
	const current = JSON.parse(await run("--json", "template", "status", "auth"))
		.data.saved;
	assert.deepEqual(current, saved);
	for (const name of ["auth-first", "auth-second"]) {
		sessions.add(name);
		await run("session", "start", name, "--template", "auth");
		// The server checks the session cookie on the very first navigation.
		assert.equal(await run("--session", name, "title"), "Signed in");
		assert.equal(
			await run("--session", name, "eval", "localStorage.clicked"),
			"yes",
		);
		await run("--session", name, "eval", 'localStorage.clicked = "changed"');
		await run("session", "stop", name);
	}
	await run("session", "start", "auth-first");
	assert.equal(
		await run("--session", "auth-first", "eval", "localStorage.clicked"),
		"changed",
	);
	await run("session", "stop", "auth-first");
	console.log(
		"PASS: auth state templates apply session cookies and localStorage before navigation, isolate copies and preserve later changes",
	);
}

async function checkTimingExample(url: string) {
	const bundle = await Bun.build({
		entrypoints: [join(repo, "examples/plugin-example.ts")],
		target: "bun",
		outdir: scratch,
		naming: "timing-plugin.mjs",
	});
	assert(bundle.success, bundle.logs.join("\n"));

	const session = "timing-demo";
	sessions.add(session);
	const started = await command(
		["--json", "session", "start", session, "--url", url, "--config", "-"],
		JSON.stringify({
			plugins: [{ id: "timing", entry: "./timing-plugin.mjs" }],
		}),
	);
	assert.equal(started.code, 0, JSON.stringify(started));
	const path = ["plugin", "timing", "timing"];
	const scope = ["--json", "--session", session];
	const help = JSON.parse(await run(...scope, "help", ...path));
	assert.ok(help.data.commands[0].usage.includes("[--json]"));
	for (const args of [
		[...path, "--unknown"],
		["--observe", ...path],
	]) {
		const invalid = await command([...scope, ...args]);
		assert.equal(invalid.code, 2, invalid.out);
		const result = JSON.parse(invalid.out);
		assert.equal(result.command, path.join(" "));
		assert.equal(result.error.code, "INVALID_ARGUMENTS");
	}
	const timing = JSON.parse(await run(...scope, ...path));
	assert.equal(timing.command, path.join(" "));
	const { data } = timing;
	assert.equal(data.url, url);
	for (const field of [
		"ttfb",
		"domContentLoaded",
		"load",
		"domInteractive",
		"transferSize",
	]) {
		assert(Number.isFinite(data[field]), field);
	}
	await run("session", "stop", session);
	console.log(
		"PASS: the bundled timing example reports page navigation metrics",
	);
}

async function checkPlugin(url: string) {
	const cleanupReceipt = join(scratch, "fixture-cleanup.txt");
	const imports = join(scratch, "fixture-imports.txt");
	await writeFile(
		join(scratch, "fixture-plugin.ts"),
		`import { appendFileSync } from "node:fs";
		import { definePlugin, z } from ${sdkImport};
		appendFileSync(${JSON.stringify(imports)}, String(process.pid) + ${JSON.stringify("\n")});
		export default definePlugin({
			name: "fixture", version: "0.1.0",
			optionsSchema: z.strictObject({ label: z.string() }),
			create({ command }) {
				const visits = new Map();
				let disposed = 0;
				let preparedLabel;
				let hasNetworkRules;
				return {
					async prepareContext({ context, options, url, capabilities, onDispose }) {
						preparedLabel = options.label;
						hasNetworkRules = Boolean(capabilities.networkRules);
						onDispose(async () => {
							if (visits.size || !context.pages().length) throw new Error("Expected page cleanup before context teardown with Chrome still open");
							await Bun.write(${JSON.stringify(cleanupReceipt)}, preparedLabel);
						});
						await context.addInitScript(({ label, url }) => {
							window.bcContext = label;
							window.bcEntry = url;
						}, { label: options.label, url });
					},
					async preparePage({ page, rawPage, onDispose }) {
						visits.set(page, 0);
						onDispose(() => { visits.delete(page); disposed++; });
						await rawPage.addInitScript(() => { window.bcPage = "page prepared"; });
					},
					commands: [
						command.page({
							name: "show page", summary: "Read the title",
							async run({ page }) {
								if (!visits.has(page)) throw new Error("Page identity changed after preparation");
								visits.set(page, visits.get(page) + 1);
								return page.title();
							},
						}),
						command.page({
							name: "visits", summary: "Count reads of the prepared page",
							run: ({ page }) => visits.get(page),
						}),
						command.session({
							name: "state", summary: "Read prepared session data",
							run: ({ config }) => ({ label: config.current.label, preparedLabel, hasNetworkRules }),
						}),
						command.session({
							name: "page stats", summary: "Count prepared and disposed pages",
							run: () => ({ open: visits.size, disposed }),
						}),
					],
				};
			},
		});`,
	);
	await writeFile(
		join(scratch, "report-plugin.ts"),
		`import { callerPath, definePlugin, z } from ${sdkImport};
		const reportFile = callerPath().meta({ id: "ReportFile" });
		export default definePlugin({
			name: "report", version: "0.1.0",
			create({ command }) {
				return { commands: [
					command.session({
						name: "export", summary: "Select a report format",
						usage: "boathook --session NAME plugin report export --format xml|json",
						flags: z.object({ format: z.enum(["xml", "json"]) }),
						run: ({ input }) => ({ format: input.format }),
					}),
					command.session({
						name: "file paths", summary: "Inspect caller-relative paths",
						args: z.object({ source: reportFile, label: z.string(), offset: z.number().int().optional() }),
						flags: z.object({ outputFile: reportFile, includeBody: z.boolean().default(true) }),
						run: async ({ input }) => ({
							source: input.source,
							content: input.includeBody ? await Bun.file(input.source).text() : null,
							label: input.label,
							offset: input.offset,
							output: input.outputFile,
						}),
					}),
				] };
			},
		});`,
	);
	const settings = {
		session: { startUrl: url },
		plugins: [
			{ id: "report", entry: "./report-plugin.ts" },
			{
				id: "fixture",
				entry: "./fixture-plugin.ts",
				options: { label: "context prepared" },
			},
		],
	};
	const config = JSON.stringify(settings);
	sessions.add("with-plugin");
	await run(
		"session",
		"start",
		"with-plugin",
		"--config",
		await writeConfigFile(config),
	);
	const bootImports = await readFile(imports, "utf8");
	assert.equal(bootImports.trim().split("\n").length, 1);
	await run(
		"session",
		"start",
		"with-plugin",
		"--config",
		await writeConfigFile(config),
	);
	assert.equal(await readFile(imports, "utf8"), bootImports);
	const invalid = JSON.stringify({
		plugins: [
			{
				id: "fixture",
				entry: "./fixture-plugin.ts",
				options: { fail: true },
			},
		],
	});
	const beforeRestart = JSON.parse(
		await run("--json", "session", "status", "with-plugin"),
	).data;
	const rejected = await command([
		"--json",
		"session",
		"restart",
		"with-plugin",
		"--config",
		await writeConfigFile(invalid),
	]);
	assert.notEqual(rejected.code, 0);
	assert.equal(JSON.parse(rejected.out).error.code, "INVALID_PLUGIN_OPTIONS");
	const afterRestart = JSON.parse(
		await run("--json", "session", "status", "with-plugin"),
	).data;
	assert.equal(afterRestart.pid, beforeRestart.pid);
	assert.equal(afterRestart.state, "running");
	const scoped = ["--session", "with-plugin"];
	const exportReport = ["plugin", "report", "export", "--format"];
	const pathCaller = await realpath(
		await mkdtemp(join(scratch, "plugin caller ")),
	);
	await writeFile(join(pathCaller, "input.txt"), "from caller");
	const pathsReceipt = await command(
		[
			"--json",
			...scoped,
			"plugin",
			"report",
			"file",
			"paths",
			"input.txt",
			"./plain",
			"--output-file=report.json",
		],
		undefined,
		pathCaller,
	);
	assert.equal(pathsReceipt.code, 0, pathsReceipt.out);
	assert.deepEqual(JSON.parse(pathsReceipt.out).data, {
		source: join(pathCaller, "input.txt"),
		content: "from caller",
		label: "./plain",
		output: join(pathCaller, "report.json"),
	});
	const literal = await command(
		[
			"--json",
			...scoped,
			"plugin",
			"report",
			"file",
			"paths",
			"input.txt",
			"--outputFile=report.json",
			"--no-include-body",
			"--",
			"--include-body",
			"-5",
		],
		undefined,
		pathCaller,
	);
	assert.equal(literal.code, 0, literal.out);
	assert.deepEqual(JSON.parse(literal.out).data, {
		source: join(pathCaller, "input.txt"),
		content: null,
		label: "--include-body",
		offset: -5,
		output: join(pathCaller, "report.json"),
	});
	assert.deepEqual(
		JSON.parse(await run(...scoped, "--json", ...exportReport, "xml")),
		{
			ok: true,
			kind: "result",
			command: "plugin report export",
			session: "with-plugin",
			data: { format: "xml" },
		},
	);
	const invalidTimeout = await command([
		...scoped,
		"--timeout",
		"bad",
		...exportReport,
		"json",
	]);
	assert.equal(invalidTimeout.code, 2);
	assert.equal(invalidTimeout.out, "");
	assert.match(invalidTimeout.err, /^INVALID_ARGUMENTS:/);
	assert.deepEqual(JSON.parse(await run(...scoped, ...exportReport, "json")), {
		format: "json",
	});
	console.log("PASS: host and plugin output formats are parsed independently");
	const discovered = JSON.parse(
		await run("--json", ...scoped, "--llms-full"),
	).data;
	assert(
		discovered.commands.some(
			({ name }: { name: string }) => name === "plugin fixture show page",
		),
	);
	const badOperand = await command([
		"--json",
		...scoped,
		"plugin",
		"fixture",
		"show",
		"page",
		"--unknown",
		"private-operand",
	]);
	assert.equal(badOperand.code, 2, badOperand.out);
	assert.equal(JSON.parse(badOperand.out).command, "plugin fixture show page");
	assert.equal(JSON.parse(badOperand.out).error.code, "INVALID_ARGUMENTS");
	const stale = await command([
		"--json",
		...scoped,
		"--snapshot-id",
		"stale",
		"plugin",
		"fixture",
		"show",
		"page",
	]);
	assert.equal(stale.code, 2, stale.out);
	assert.equal(JSON.parse(stale.out).command, "plugin fixture show page");
	assert.equal(JSON.parse(stale.out).error.code, "STALE_REF");
	async function fixtureCommand(session: string, ...args: string[]) {
		return JSON.parse(
			await run("--json", "--session", session, "plugin", "fixture", ...args),
		).data;
	}
	assert.equal(
		await fixtureCommand("with-plugin", "show", "page"),
		"context prepared/page prepared",
	);
	assert.equal(await fixtureCommand("with-plugin", "visits"), 1);
	await run(...scoped, "tab", "new", url);
	assert.equal(await run(...scoped, "title"), "context prepared/page prepared");
	assert.equal(await fixtureCommand("with-plugin", "visits"), 0);
	const observed = {
		label: "context prepared",
		preparedLabel: "context prepared",
		hasNetworkRules: true,
	};
	assert.deepEqual(await fixtureCommand("with-plugin", "state"), observed);

	assert.equal(
		await fixtureCommand("with-plugin", "show", "page"),
		"context prepared/page prepared",
	);

	sessions.add("with-plugin-peer");
	await run(
		"session",
		"start",
		"with-plugin-peer",
		"--config",
		await writeConfigFile(config),
	);
	assert.deepEqual(await fixtureCommand("with-plugin-peer", "state"), observed);
	assert.equal(await fixtureCommand("with-plugin-peer", "visits"), 0);
	await run("--session", "with-plugin-peer", "tab", "new", url);
	assert.deepEqual(await fixtureCommand("with-plugin-peer", "page", "stats"), {
		open: 2,
		disposed: 0,
	});
	await run("--session", "with-plugin-peer", "tab", "close");
	assert.deepEqual(await fixtureCommand("with-plugin-peer", "page", "stats"), {
		open: 1,
		disposed: 1,
	});
	assert.equal(await fixtureCommand("with-plugin", "visits"), 1);
	await run("session", "stop", "with-plugin-peer");
	const enabled = JSON.parse(
		await run("--json", ...scoped, "plugin", "list"),
	).data;
	assert.deepEqual(
		enabled.map(({ id }: { id: string }) => id),
		["report", "fixture"],
	);
	const isolated = JSON.parse(
		await run("--json", "--session", "qb", "plugin", "list"),
	).data;
	assert.deepEqual(isolated, []);
	const oldTabs = JSON.parse(
		await run("--json", ...scoped, "tab", "list"),
	).data;
	const nextUrl = new URL("/updated-entry", url).href;
	const nextConfig = JSON.stringify({
		...settings,
		session: { startUrl: nextUrl },
	});
	const restarted = JSON.parse(
		await run(
			"--json",
			"session",
			"restart",
			"with-plugin",
			"--config",
			await writeConfigFile(nextConfig),
		),
	).data;
	assert.equal(restarted.activeUrl, nextUrl);
	assert.equal(await Bun.file(cleanupReceipt).text(), "context prepared");
	assert.deepEqual(await fixtureCommand("with-plugin", "state"), observed);
	assert.equal(await fixtureCommand("with-plugin", "visits"), 0);
	assert.equal(
		await run(...scoped, "eval", "document.body.dataset.entry"),
		nextUrl,
	);
	const tabs = JSON.parse(await run("--json", ...scoped, "tab", "list")).data;
	assert.equal(tabs[0].url, url);
	assert.equal(tabs[1].url, nextUrl);
	assert.equal(tabs[1].active, true);
	assert.deepEqual(
		tabs.map(({ tabId }: { tabId: string }) => tabId),
		oldTabs.map(({ tabId }: { tabId: string }) => tabId),
	);
	await run("session", "stop", "with-plugin");
	console.log(
		"PASS: plugin preparation binds stable pages, releases closed tabs, and isolates session instances",
	);
}

async function checkDisposalFailures(url: string) {
	const name = "disposal-failures";
	sessions.add(name);
	const plugins = await Promise.all(
		["first", "second"].map(async (id) => {
			const entry = join(scratch, `${id}-dispose.ts`);
			await writeFile(
				entry,
				`import { definePlugin } from ${sdkImport};
			export default definePlugin({name: "${id}", version:"1.0.0", create() {
				return {${id === "first" ? "preparePage" : "prepareContext"}({onDispose}) {
					onDispose(async () => {throw new Error("private-reason");});
				}};
			}});`,
			);
			return { id, entry };
		}),
	);
	await run(
		"session",
		"start",
		name,
		"--url",
		url,
		"--config",
		await writeConfigFile(JSON.stringify({ plugins })),
	);
	const stopped = await command(["--json", "session", "stop", name]);
	assert.equal(stopped.code, 1, stopped.out);
	const { error, data } = JSON.parse(stopped.out);
	assert.equal(error.code, "STOP_FAILED");
	assert(!stopped.out.includes("private-reason"));
	assert.equal(data.state, "stopped");
	assert.equal(data.checkpoint, "saved");
	assert.match(data.issues[0].tab, /^t-/);
	assert.deepEqual(data.issues, [
		{
			code: "PLUGIN_DISPOSE_FAILED",
			plugin: "first",
			scope: "page",
			tab: data.issues[0].tab,
		},
		{ code: "PLUGIN_DISPOSE_FAILED", plugin: "second", scope: "context" },
	]);
	assert.equal(
		JSON.parse(await run("--json", "session", "status", name)).data.state,
		"stopped",
	);
	console.log(
		"PASS: failed plugin disposal identifies both owners and confirms profile release",
	);
}

async function checkRollback(url: string) {
	const name = "rollback-test";
	const entry = join(scratch, "rollback-plugin.ts");
	const cleanupReceipt = join(scratch, "rollback-cleanup.jsonl");
	const pageCleanupReceipt = join(scratch, "rollback-page-cleanup.txt");
	await writeFile(
		entry,
		String.raw`
		import { appendFile } from "node:fs/promises";
		import { definePlugin, z } from ${sdkImport};
		export default definePlugin({
			name: "rollback-fixture", version: "0.1.0",
			optionsSchema: z.object({ value: z.string() }),
			create({ command }) {
				let context;
				let value;
				const pageValues = new Map();
				return {
					prepareContext({ context: browserContext, options, onDispose }) {
						context = browserContext;
						value = options.value;
						onDispose(async () => {
							const receipt = { value, connected: context.browser()?.isConnected() ?? false };
							await appendFile(${JSON.stringify(cleanupReceipt)}, JSON.stringify(receipt) + "\n");
						});
						if (value === "fail-context") throw Error("test restart context failure");
					},
					preparePage({ page, onDispose }) {
						const preparedValue = value;
						pageValues.set(page, preparedValue);
						onDispose(async () => {
							pageValues.delete(page);
							if (preparedValue === "fail-page") {
								await appendFile(${JSON.stringify(pageCleanupReceipt)}, preparedValue + "\n");
							}
						});
						if (preparedValue === "fail-page") throw Error("test restart page failure");
					},
					async applyOptions({ previous, next, onRollback }) {
						onRollback(() => {
							if (next.value === "reject-rollback") throw Error("test rollback failure");
							value = previous.value;
						});
						value = next.value;
						if (value === "reject" || value === "reject-rollback") throw Error("test update rejection");
						if (value === "reject-popup") {
							const popup = context.waitForEvent("page", { timeout: 5_000 });
							// Patchright grants user activation only to main-world evaluation.
							await context.pages()[0].evaluate(() => { window.open("/popup?config-rollback"); }, undefined, { isolatedContext: false });
							await (await popup).waitForLoadState("domcontentloaded");
							throw Error("test popup update rejection");
						}
					},
					commands: [
						command.session({ name: "value", summary: "Read value", run: () => value }),
						command.session({
							name: "set", summary: "Set value", args: z.object({ value: z.string() }),
							run: ({ config, input }) => config.change(() => ({ options: { value: input.value }, data: input.value })),
						}),
						command.page({ name: "prepared", summary: "Read page preparation value", run: ({ page }) => pageValues.get(page) }),
					],
				};
			},
		});`,
	);
	const config = JSON.stringify({
		session: { startUrl: url },
		plugins: [{ id: "rollback-fixture", entry, options: { value: "old" } }],
	});
	sessions.add(name);
	await run(
		"session",
		"start",
		name,
		"--config",
		await writeConfigFile(config),
	);
	const scoped = ["--session", name];
	const plugin = [...scoped, "plugin", "rollback-fixture"];
	const inspect = async () =>
		JSON.parse(await run("--json", ...scoped, "config", "inspect")).data;
	const original = await inspect();
	const value = async () =>
		JSON.parse(await run("--json", ...plugin, "value")).data;
	assert.equal(await value(), "old");
	await run(...plugin, "set", "saved");
	assert.equal(await value(), "saved");
	const saved = await inspect();
	assert.notEqual(saved.revision, original.revision);
	const persistedConfig = () =>
		storage().session(state, storageId(name)).read()?.record;
	const persisted = persistedConfig();
	assert(persisted);
	const failed = await command(["--json", ...plugin, "set", "reject"]);
	assert.notEqual(failed.code, 0);
	assert.match(failed.out, /test update rejection/);
	assert.equal(await value(), "saved");
	assert.deepEqual(persistedConfig(), persisted);
	const rejectedPopup = await command([
		"--json",
		...plugin,
		"set",
		"reject-popup",
	]);
	assert.notEqual(rejectedPopup.code, 0);
	assert.match(rejectedPopup.out, /test popup update rejection/);
	assert.equal(await value(), "saved");
	assert.deepEqual(persistedConfig(), persisted);
	const popup = JSON.parse(
		await run("--json", ...scoped, "tab", "list"),
	).data.find(({ url }: { url: string }) =>
		url.endsWith("/popup?config-rollback"),
	);
	assert(
		popup,
		"Popup opened during the rejected change must remain available",
	);
	const prepared = JSON.parse(
		await run(
			"--json",
			...scoped,
			"--tab",
			popup.tabId,
			"plugin",
			"rollback-fixture",
			"prepared",
		),
	).data;
	assert.equal(prepared, "saved");
	await run(...scoped, "--tab", popup.tabId, "tab", "close");
	console.log(
		"PASS: a popup opened during an update prepares after rollback using the committed options",
	);
	await run("session", "restart", name);
	assert.equal(await value(), "saved");

	const savedTabUrl = new URL("/saved-tab", url).href;
	await run(...scoped, "tab", "new", savedTabUrl);
	await run(...scoped, "eval", 'localStorage.setItem("restart-test", "kept")');
	const tabs = () =>
		waitForFixtureTabs(name, [url, savedTabUrl], "Smoke ready");
	const savedTabs = await tabs();

	const socketPath = (await inspect()).socketPath;
	const { ino } = await lstat(socketPath);
	const savedProcess = await readFile(ownerPath(name), "utf8");
	const savedToken = (await daemonEndpoint(name)).token;
	const wrongEntry = join(scratch, "unsupported-api.ts");
	await writeFile(
		wrongEntry,
		'export default { name: "rollback-fixture", version: "0.1.0", apiVersion: 1 };',
	);
	const preflight = await command([
		"--json",
		"session",
		"restart",
		name,
		"--config",
		await writeConfigFile(
			JSON.stringify({
				plugins: [{ id: "rollback-fixture", entry: wrongEntry }],
			}),
		),
	]);
	assert.equal(JSON.parse(preflight.out).error.code, "PLUGIN_API_UNSUPPORTED");
	assert.equal(await readFile(ownerPath(name), "utf8"), savedProcess);
	assert.ok((await daemonEndpoint(name)).token === savedToken);
	assert.equal((await lstat(socketPath)).ino, ino);
	assert.equal(await value(), "saved");
	console.log(
		"PASS: failed preflight leaves the current daemon and socket intact",
	);

	const failureConfig = (value: string) =>
		JSON.stringify({
			session: { startUrl: new URL("/failed-replacement", url).href },
			plugins: [{ id: "rollback-fixture", entry, options: { value } }],
		});
	async function receipts(label: string) {
		return (await readFile(cleanupReceipt, "utf8"))
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line))
			.filter(({ value }) => value === label);
	}
	async function assertRecovered() {
		const recovered = await inspect();
		assert.equal(recovered.state, "running");
		assert.equal(recovered.revision, saved.revision);
		assert.deepEqual(await tabs(), savedTabs);
		assert.equal(await value(), "saved");
		assert.equal(
			await run(...scoped, "eval", 'localStorage.getItem("restart-test")'),
			"kept",
		);
	}
	for (const [phase, stage] of [
		["fail-page", "preparePage"],
		["fail-context", "prepareContext"],
	] as const) {
		const badRestart = await command([
			"--json",
			"session",
			"restart",
			name,
			"--config",
			await writeConfigFile(failureConfig(phase)),
		]);
		assert.equal(badRestart.code, 1, badRestart.out);
		const { error } = JSON.parse(badRestart.out);
		assert.equal(error.code, "PLUGIN_PREPARE_FAILED");
		assert.match(error.message, new RegExp(stage));
		assert.match(
			error.message,
			/Restored session using original configuration/,
		);
		assert.deepEqual(await receipts(phase), [
			{ value: phase, connected: true },
		]);
		await assertRecovered();
	}
	assert.equal(await Bun.file(pageCleanupReceipt).text(), "fail-page\n");
	console.log(
		"PASS: takeover failures clean plugins once and restore the previous session",
	);

	const previousCleanup = await receipts("saved");
	assert.equal(previousCleanup.length, 3);
	assert(previousCleanup.every(({ connected }) => connected));
	const running = JSON.parse(
		await run("--json", "session", "status", name),
	).data;
	const admitted = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	drainResponse = async () => {
		admitted.resolve();
		await release.promise;
		return new Response("released");
	};
	const drainScript = join(scratch, "drain.ts");
	await writeFile(
		drainScript,
		`export default async ({ page, signal }) => {
			const body = await page.evaluate(async () => (await fetch("/drain")).text());
			return { body, aborted: signal.aborted };
		}`,
	);
	const inFlight = command([
		"--json",
		...scoped,
		"run-code",
		"--filename",
		drainScript,
	]);
	const admissionTimeout = setTimeout(
		() => admitted.reject(new Error("Drain script did not start")),
		10_000,
	);
	try {
		await Promise.race([
			admitted.promise,
			inFlight.then((receipt) => assert.fail(JSON.stringify(receipt))),
		]);
		const active = JSON.parse(
			await run("--json", "session", "status", name),
		).data;
		assert.equal(active.pid, running.pid);
		assert.equal(active.activeCommand.command, "run-code");
		assert(Number.isInteger(active.activeCommand.elapsedMs));
		assert.match(
			await run("session", "status", name),
			/Executing run-code has been running for [0-9]+ milliseconds/,
		);
		process.kill(running.pid, "SIGTERM");
		await Bun.sleep(100);
		release.resolve();
		const receipt = await inFlight;
		assert.equal(receipt.code, 0, receipt.out);
		const { data } = JSON.parse(receipt.out);
		assert.equal(data.body, "released");
		assert.equal(data.aborted, true);
	} finally {
		clearTimeout(admissionTimeout);
		release.resolve();
		await inFlight;
		drainResponse = undefined;
	}
	await waitForSocketRelease(socketPath);
	await assertRuntimeRemoved(name, socketPath);
	assert.deepEqual(await receipts("saved"), [
		...previousCleanup,
		{ value: "saved", connected: true },
	]);
	console.log(
		"PASS: SIGTERM drains the script reply, awaits plugin cleanup and removes runtime files",
	);

	// Simulate a private owner record left behind by a previous daemon that exited abruptly.
	await writeFile(ownerPath(name), savedProcess, { mode: 0o600 });
	const failedStart = await command([
		"--json",
		"session",
		"start",
		name,
		"--config",
		await writeConfigFile(failureConfig("fail-context")),
	]);
	assert.equal(JSON.parse(failedStart.out).error.code, "PLUGIN_PREPARE_FAILED");
	await assertRuntimeRemoved(name, socketPath);
	assert.deepEqual(await receipts("fail-context"), [
		{ value: "fail-context", connected: true },
		{ value: "fail-context", connected: true },
	]);
	await run("session", "start", name);
	await assertRecovered();
	console.log(
		"PASS: failed startup removes runtime files and releases the profile",
	);
	await run(
		...scoped,
		"run-code",
		"await Promise.all(page.context().pages().map(tab => tab.close())); return true;",
	);
	const missingTab = await command(["--json", ...scoped, "title"]);
	assert.equal(JSON.parse(missingTab.out).error.code, "TAB_GONE");
	const enabled = JSON.parse(
		await run("--json", ...scoped, "plugin", "list"),
	).data;
	assert.equal(enabled[0].id, "rollback-fixture");
	await run(...plugin, "set", "changed-without-page");
	assert.equal(await value(), "changed-without-page");
	const inspected = JSON.parse(
		await run(
			"--json",
			...scoped,
			"config",
			"inspect",
			"--plugin",
			"rollback-fixture",
		),
	).data;
	assert.deepEqual(inspected.plugin.options, { value: "changed-without-page" });
	console.log(
		"PASS: plugin configuration is persisted and a failed restart restores the previous session",
	);

	await run(...scoped, "tab", "new", url);
	const rejectedRollback = await command([
		"--json",
		...plugin,
		"set",
		"reject-rollback",
	]);
	assert.notEqual(rejectedRollback.code, 0);
	assert.equal(
		JSON.parse(rejectedRollback.out).error.code,
		"CONFIG_ROLLBACK_FAILED",
	);
	for (const args of [
		[...scoped, "title"],
		[...plugin, "prepared"],
	]) {
		const blocked = await command(["--json", ...args]);
		assert.equal(JSON.parse(blocked.out).error.code, "RESTART_REQUIRED");
	}
	const status = JSON.parse(
		await run("--json", "session", "status", name),
	).data;
	assert.equal(status.restartRequired, true);
	const committed = await inspect();
	assert.equal(committed.restartRequired, true);
	assert.deepEqual(committed.rollbackFailed, ["rollback-fixture"]);
	await run(...scoped, "trace", "status");
	await run("session", "restart", name);
	assert.equal((await inspect()).restartRequired, false);
	assert.equal(await value(), "changed-without-page");
	assert.equal(await run(...scoped, "title"), "Smoke ready");
	await run("session", "stop", name);
	console.log("PASS: failed rollback fences browser commands until restart");
}

async function checkScopedRegistryPlugin() {
	const directory = join(scratch, "registry-project");
	const id = "registry-fixture";
	const name = `@boathook-smoke/${id}`;
	const version = "1.0.0";
	const metadata = {
		name,
		version,
		type: "module",
		exports: "./index.js",
		scripts: { preinstall: "exit 1", postinstall: "exit 1" },
	};
	const archive = await new Bun.Archive(
		{
			"package/package.json": JSON.stringify(metadata),
			"package/index.js": "export default {};",
			[`package/${pluginManifestFile}`]: JSON.stringify({
				id,
				version,
				apiVersion: PLUGIN_API_VERSION,
				commands: [],
			}),
		},
		{ compress: "gzip" },
	).bytes();
	const metadataPath = `/npm/${name}`;
	const archivePath = `${metadataPath}/-/${id}-${version}.tgz`;
	const token = crypto.randomUUID();
	const requests = new Set<string>();
	let alternateDownloads = 0;
	let external = false;
	const mirror = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			if (
				request.headers.has("authorization") ||
				decodeURIComponent(new URL(request.url).pathname) !== archivePath
			)
				return new Response(null, { status: 403 });
			alternateDownloads++;
			return new Response(archive);
		},
	});
	const registry = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request, server) {
			if (request.headers.get("authorization") !== `Bearer ${token}`)
				return new Response(null, { status: 401 });
			const path = decodeURIComponent(new URL(request.url).pathname);
			requests.add(path);
			if (path === archivePath) return new Response(archive);
			if (path !== metadataPath) return new Response(null, { status: 404 });
			return Response.json({
				name,
				"dist-tags": { latest: version },
				versions: {
					[version]: {
						...metadata,
						dist: {
							tarball: new URL(archivePath, external ? mirror.url : server.url)
								.href,
						},
					},
				},
			});
		},
	});
	try {
		await mkdir(directory);
		await Bun.write(join(directory, "package.json"), '{"private":true}');
		const url = new URL("npm/", registry.url).href;
		const project = join(directory, ".npmrc");
		const user = join(directory, "user.npmrc");
		const install = async (options = {}) => {
			requests.clear();
			const result = await command(
				["--json", "plugin", "install", name],
				undefined,
				directory,
				{
					PATH: "/usr/bin:/bin",
					HOME: directory,
					XDG_CONFIG_HOME: directory,
					BUN_CONFIG_REGISTRY: "",
					BUN_CONFIG_TOKEN: "",
					npm_config_userconfig: user,
					npm_config_globalconfig: join(directory, "global.npmrc"),
					npm_config_registry: "http://127.0.0.1:1/",
					npm_config_fetch_retries: "0",
					...options,
				},
			);
			assert(!result.out.includes(token) && !result.err.includes(token));
			assert.equal(result.code, 0, result.out + result.err);
			const installed = JSON.parse(result.out).data;
			assert.equal(installed.id, id);
			assert.equal(installed.version, version);
			assert.deepEqual(
				requests,
				new Set(external ? [metadataPath] : [metadataPath, archivePath]),
			);
		};
		const scope = `@boathook-smoke:registry=${url}\n//${registry.url.host}/npm/:_authToken=\${NPM_TOKEN}\n`;
		await Bun.write(project, scope);
		await install({ NPM_TOKEN: token });
		// A repository's scope must not redirect an explicitly targeted reinstall.
		await Bun.write(
			project,
			"@boathook-smoke:registry=http://127.0.0.1:1/\npackage-lock-only=true\n",
		);
		const explicit = {
			BUN_CONFIG_REGISTRY: url.slice(0, -1),
			BUN_CONFIG_TOKEN: token,
		};
		await install(explicit);
		await Bun.write(user, scope);
		await install({ BUN_CONFIG_REGISTRY: mirror.url.href, NPM_TOKEN: token });
		await Bun.write(user, "");
		await Bun.write(project, "");
		const config = join(directory, ".bunfig.toml");
		await Bun.write(
			config,
			`[install.scopes]\n"@boathook-smoke" = {url = "${url}", token = "$SMOKE_TOKEN"}\n`,
		);
		await install({ SMOKE_TOKEN: token });
		await Bun.write(config, "");
		external = true;
		await install({
			...explicit,
			// npm requires an explicit opt-in for a separate archive host.
			npm_config_allow_remote: "root",
			BOATHOOK_STATE_DIR: join(directory, "mirror-test"),
		});
		assert(alternateDownloads > 0);
		console.log(
			"PASS: Private plugin installs and updates authenticate registry requests, isolate mirror downloads and skip lifecycle scripts",
		);
	} finally {
		registry.stop(true);
		mirror.stop(true);
	}
}

async function checkInstalledPlugin(url: string) {
	for (const source of ["demo@bad^range", "demo@npm:other@1.0.0"]) {
		const invalid = await command(["--json", "plugin", "install", source]);
		assert.equal(JSON.parse(invalid.out).error.code, "INVALID_PLUGIN_SOURCE");
	}
	const importTrace = join(scratch, "installed-plugin-imports.txt");
	const directory = join(scratch, "fixture-package");
	await mkdir(directory);
	await cp(fixtureSdk, join(directory, "sdk.js"));
	const evidence = {
		name: "Canvas evidence",
		path: join(scratch, "failed-plugin.png"),
		contentType: "image/png",
	};
	const paintedEvidence = {
		...evidence,
		path: join(scratch, "passed-plugin.png"),
	};
	await writeFile(
		join(directory, "package.json"),
		JSON.stringify({
			name: "boathook-smoke-package",
			version: "0.1.0",
			type: "module",
			exports: "./index.js",
		}),
	);
	await writeFile(
		join(directory, "probe.js"),
		'export const prefix = "Bundled dependency";',
	);
	const entry = join(directory, "index.js");
	await writeFile(
		entry,
		`
		import { appendFileSync } from "node:fs";
		import { prefix } from "./probe.js";
		import { CommandError, definePlugin, pluginResponse, z } from "./sdk.js";
		appendFileSync(${JSON.stringify(importTrace)}, "loaded ");
		export default definePlugin({
			name: "installed-fixture", version: "0.1.0",
			optionsSchema: z.object({ label: z.string().default("default label") }),
			create({ command }) {
				let label;
				return {
					prepareContext({ options }) { label = options.label; },
					commands: [
						command.page({
							name: "title", summary: "Read the title", usage: "plugin installed-fixture title",
							async run({ page }) { return prefix + ": " + label + ": " + await page.title(); },
						}),
						command.page({
							name: "canvas assert", summary: "Assert that the canvas node is rendered",
							async run({ page }) {
								const painted = await page.evaluate(() =>
									document.querySelector('#diagram')?.getContext('2d')?.getImageData(8, 8, 1, 1).data[3] === 255
								);
								if (!painted) throw new Error("Canvas node was not rendered");
								for (const isolated of [undefined, true, false]) {
									const expected = isolated === false;
									const visible = await page.evaluate(id => window.canvasNode?.id === id, "diagram", isolated);
									const handle = await page.evaluateHandle(() => window.canvasNode, undefined, isolated);
									try {
										if (visible !== expected || Boolean(handle.asElement()) !== expected)
											throw new Error("Plugin evaluated in the wrong world");
									} finally {
										await handle.dispose();
									}
								}
								const evidence = ${JSON.stringify(paintedEvidence)};
								await page.screenshot({ path: evidence.path });
								return pluginResponse({ painted }, [evidence]);
							},
						}),
						command.page({
							name: "invalid-error", summary: "Fail with an invalid exit code",
							run() { throw new CommandError("", "", 0); },
						}),
						command.page({
							name: "fail-with-evidence", summary: "Capture evidence before failing",
							async run({ page }) {
								const evidence = ${JSON.stringify(evidence)};
								await page.screenshot({ path: evidence.path });
								throw new CommandError("FIXTURE_ASSERTION_FAILED", "Expected failure with evidence", 2, [evidence]);
							},
						}),
					],
				};
			},
		});`,
	);
	const { default: plugin } = await import(entry);
	await writeFile(
		join(directory, pluginManifestFile),
		JSON.stringify(describePlugin(plugin)),
	);
	const beforeInstall = await Bun.file(importTrace).text();
	const install = async () =>
		JSON.parse(await run("--json", "plugin", "install", directory)).data;
	const originalInstall = await install();
	const installed = await install();
	assert.equal(installed.id, "installed-fixture");
	assert.equal(installed.version, "0.1.0");
	assert.notEqual(installed.entry, originalInstall.entry);
	assert.equal(await Bun.file(originalInstall.entry).exists(), false);
	assert.equal(await Bun.file(importTrace).text(), beforeInstall);
	await rename(directory, join(scratch, "moved-fixture-package"));
	const missingEntry = {
		id: "stale-fixture",
		version: "0.1.0",
		apiVersion: PLUGIN_API_VERSION,
		entry: join(scratch, "missing-plugin.js"),
		source: "stale-fixture",
		commands: [],
	};
	const index = join(state, "plugins", "installed.json");
	const records = await Bun.file(index).json();
	await writeFile(index, JSON.stringify([...records, missingEntry]));
	const listed = JSON.parse(await run("--json", "plugin", "list")).data;
	assert(listed.some(({ id }: { id: string }) => id === "installed-fixture"));
	assert(listed.some(({ id }: { id: string }) => id === missingEntry.id));
	const help = JSON.parse(
		await run("--json", "help", "plugin", installed.id, "title"),
	).data;
	assert.deepEqual(
		help.commands.map(({ name }: { name: string }) => name),
		[`plugin ${installed.id} title`],
	);
	assert.equal(
		help.commands[0].usage,
		"boathook [--json] --session NAME plugin installed-fixture title",
	);
	assert.equal(help.commands[0].plugin.apiVersion, PLUGIN_API_VERSION);
	assert.equal(
		help.commands[0].plugin.optionsSchema.properties.label.default,
		"default label",
	);
	assert.equal(await Bun.file(importTrace).text(), beforeInstall);
	const name = "global-plugin";
	const other = "additional-fixture";
	const otherEntry = join(scratch, `${other}.ts`);
	await writeFile(
		otherEntry,
		`import { definePlugin } from ${sdkImport};
		export default definePlugin({ name: "additional-fixture", version: "0.1.0", create: () => ({}) });`,
	);
	const disabled = "disabled-fixture";
	const options = { label: "preview" };
	sessions.add(name);
	const started = await command(
		[
			"--json",
			"session",
			"start",
			name,
			"--url",
			url,
			"--config",
			"-",
			"--plugin",
			installed.id,
			"--plugin",
			other,
		],
		JSON.stringify({
			plugins: [
				{ id: "uninstalled-fixture" },
				{ id: "missing-path", entry: "./no-such-plugin.ts" },
				{ id: missingEntry.id },
				{ id: disabled, enabled: false },
				{ id: installed.id, enabled: false, options },
				{ id: other, entry: otherEntry, enabled: false },
			],
		}),
	);
	assert.equal(started.code, 0, started.out + started.err);
	const start = JSON.parse(started.out).data;
	assert.deepEqual(start.config.plugins, [
		{ id: disabled, enabled: false },
		{
			id: installed.id,
			entry: installed.entry,
			source: installed.source,
			enabled: true,
		},
		{
			id: other,
			entry: await realpath(otherEntry),
			source: otherEntry,
			enabled: true,
		},
	]);
	assert.match(started.err, /\[WARN\].*uninstalled-fixture.*Skipping/);
	assert.match(started.err, /\[WARN\].*missing-path.*Skipping/);
	assert.match(started.err, /\[WARN\].*stale-fixture.*Skipping/);
	assert(!started.err.includes(disabled));
	const scoped = ["--session", name];
	assert.match(
		await complete("bash", ...scoped, "plugin", installed.id, "ti"),
		/^title$/,
	);
	const status = async () =>
		JSON.parse(await run("--json", "session", "status", name)).data;
	const configured = async () =>
		JSON.parse(
			await run(
				"--json",
				...scoped,
				"config",
				"inspect",
				"--plugin",
				installed.id,
			),
		).data.plugin;
	const toggle = async (operation: "enable" | "disable") =>
		JSON.parse(
			await run("--json", ...scoped, "plugin", operation, installed.id),
		).data;
	const listedIds = async () =>
		JSON.parse(await run("--json", ...scoped, "plugin", "list")).data.map(
			({ id }: { id: string }) => id,
		);
	const retainedUrl = new URL("/retained-tab", url).href;
	const tabs = () =>
		waitForFixtureTabs(name, [url, retainedUrl], "Smoke ready");
	const titleCommand = [...scoped, "plugin", installed.id, "title"];
	assert.deepEqual(await listedIds(), [installed.id, other]);
	assert.equal(
		JSON.parse(await run(...titleCommand)),
		"Bundled dependency: preview: Smoke ready",
	);
	const pluginTab = [...scoped, "--tab", "plugin-test"];
	await run(...scoped, "tab", "new", "about:blank", "--name", "plugin-test");
	await run(...pluginTab, "eval", 'document.title = "Named plugin page"');
	assert.match(
		await complete("bash", ...pluginTab, "plugin", installed.id, "ti"),
		/^title$/,
	);
	assert.equal(
		JSON.parse(await run(...pluginTab, "plugin", installed.id, "title")),
		"Bundled dependency: preview: Named plugin page",
	);
	await run(...pluginTab, "tab", "close");
	await run(...scoped, "tab", "new", retainedUrl);
	const savedTabs = await tabs();
	const failed = await command([
		"--json",
		...scoped,
		"plugin",
		"enable",
		disabled,
	]);
	assert.equal(JSON.parse(failed.out).error.code, "PLUGIN_NOT_INSTALLED");
	assert.equal((await status()).pid, start.pid);
	const deactivated = await toggle("disable");
	assert.deepEqual(deactivated, {
		id: installed.id,
		enabled: false,
		changed: true,
		state: "running",
		restarted: true,
	});
	assert.deepEqual(await listedIds(), [other]);
	assert.deepEqual(await configured(), {
		...start.config.plugins[1],
		enabled: false,
		options,
	});
	assert.deepEqual(await tabs(), savedTabs);
	const stoppedPlugin = await command(["--json", ...titleCommand]);
	assert.equal(JSON.parse(stoppedPlugin.out).error.code, "PLUGIN_NOT_ENABLED");
	const afterDisable = await status();
	assert.notEqual(afterDisable.pid, start.pid);
	assert.deepEqual(await toggle("disable"), {
		...deactivated,
		changed: false,
		restarted: false,
	});
	assert.equal((await status()).pid, afterDisable.pid);
	const activated = await toggle("enable");
	assert.deepEqual(activated, { ...deactivated, enabled: true });
	assert.deepEqual(await tabs(), savedTabs);
	assert.equal(
		JSON.parse(await run(...titleCommand)),
		"Bundled dependency: preview: Smoke ready",
	);
	await run("session", "stop", name);
	assert.deepEqual(await toggle("disable"), {
		...deactivated,
		state: "stopped",
		restarted: false,
	});
	assert.deepEqual(await toggle("enable"), {
		...activated,
		state: "stopped",
		restarted: false,
	});
	assert.equal((await status()).state, "stopped");
	await run("session", "start", name);
	assert.equal(
		JSON.parse(await run(...titleCommand)),
		"Bundled dependency: preview: Smoke ready",
	);
	assert.deepEqual(await tabs(), savedTabs);
	await checkCanvasPlugin(name, installed.id, url, paintedEvidence);
	const failureArgs = ["plugin", installed.id, "fail-with-evidence"];
	const failedCommand = await command(["--json", ...scoped, ...failureArgs]);
	assert.equal(failedCommand.code, 2, failedCommand.out + failedCommand.err);
	const failedReceipt = JSON.parse(failedCommand.out);
	assert.equal(failedReceipt.kind, "result");
	assert.equal(failedReceipt.error.code, "FIXTURE_ASSERTION_FAILED");
	assert.deepEqual(failedReceipt.attachments, [evidence]);
	assert((await lstat(evidence.path)).size > 0);
	const invalidError = ["plugin", installed.id, "invalid-error"];
	const single = await command(["--json", ...scoped, ...invalidError]);
	assert.equal(single.code, 1);
	const failure = JSON.parse(single.out);
	assert.equal(failure.ok, false);
	assert.equal(failure.error.code, "PLUGIN_COMMAND_FAILED");
	assert(failure.error.message);
	const batch = await command(
		["--json", ...scoped, "batch"],
		[["eval", "false"], invalidError, ["title"]]
			.map((row) => JSON.stringify(row))
			.join("\n"),
	);
	assert.equal(batch.code, single.code);
	const lines = batch.out.split("\n").map((line) => JSON.parse(line));
	assert.equal(lines.length, 2);
	assert.equal(lines[0].ok, true);
	assert.equal(lines[0].data, false);
	assert.deepEqual(lines[1], failure);

	console.log("PASS: configured plugin keeps evidence on failure in CLI JSON");
	await run(
		"session",
		"restart",
		name,
		"--config",
		await writeConfigFile("{}"),
	);
	assert.deepEqual(await listedIds(), []);
	await rename(installed.entry, `${installed.entry}.moved`);
	assert.deepEqual(
		JSON.parse(await run("--json", "help", "plugin", installed.id, "title"))
			.data,
		help,
	);
	console.log(
		"PASS: offline plugin manifests, repeatable activation, persisted options, restored tabs, and stopped-session toggles",
	);
}

async function checkCanvasPlugin(
	enabled: string,
	plugin: string,
	url: string,
	evidence: CommandAttachment,
) {
	const disabled = "canvas-control";
	sessions.add(disabled);
	await run("session", "start", disabled, "--url", url);
	const findCanvas = async (name: string) => {
		const { commands } = JSON.parse(
			await run("--json", "--session", name, "--llms-full"),
		).data;
		return commands.some(
			({ name }: { name: string }) => name === `plugin ${plugin} canvas assert`,
		);
	};
	assert.equal(await findCanvas(enabled), true);
	assert.equal(await findCanvas(disabled), false);

	const screenshot = join(scratch, "canvas-check.png");
	const canvasUrl = new URL("/canvas", url).href;
	await run("--session", enabled, "goto", canvasUrl);
	const args = ["plugin", plugin, "canvas", "assert"];
	const receipt = JSON.parse(
		await run("--json", "--session", enabled, ...args),
	);
	assert.deepEqual(receipt.data, { painted: true });
	assert.deepEqual(receipt.attachments, [evidence]);
	assert((await lstat(evidence.path)).size > 0);
	await run("--session", enabled, "screenshot", "take", "--out", screenshot);
	assert((await lstat(screenshot)).size > 0);
	const result = await command(["--json", "--session", disabled, ...args]);
	assert.notEqual(result.code, 0, result.out);
	assert.equal(JSON.parse(result.out).error.code, "PLUGIN_NOT_ENABLED");
	assert.equal(
		JSON.parse(await run("--json", "--session", disabled, "snapshot")).ok,
		true,
	);
	await run("session", "stop", disabled);
	console.log(
		"PASS: a packaged plugin runs a Canvas assertion in the enabled session",
	);
}

// Each CI process owns its fixture, state directory, sockets and cleanup.
// Keep checks that share a session or template in the same suite.
const suites: Record<Suite, () => Promise<void>> = {
	async lifecycle() {
		sessions.add("qa");
		sessions.add("qb");
		await checkAbandonedStarts();
		await checkInstanceLimits();
		await checkSessions(fixture.url.href);
		await checkIdleShutdown(fixture.url.href);
		await checkDispatch();
		// Exercise the next script on the same tab immediately after cancellation,
		// before the unrelated burst of CLI argument-error cases in checkRunCode.
		await checkCancellation();
		await checkPaths();
		await checkRunCode();
		await checkForcedStop(fixture.url.href);
		await run("session", "stop", "qa");
		await checkTabs();
		await run("session", "stop", "qb");
	},
	async config() {
		await checkRetention();
		await checkColdStart(fixture.url.href);
		await checkChromeArgs();
		await checkCommandConfig(fixture.url.href);
		await checkEventCapture();
		await checkNamedTabs(fixture.url.href);
		await checkPageResources(fixture.url.href);
		await checkTabExecution();
		await checkTabRestoreAfterOutage();
		await checkCommandRecovery(fixture.url.href);
	},
	async plugins() {
		sessions.add("qb");
		await run("session", "start", "qb", "--url", fixture.url.href);
		await checkTemplate(fixture.url.href);
		await checkVerifiedTemplate(fixture.url.href);
		await checkImportedTemplate(fixture.url.href);
		await checkMultiSiteDraft(fixture.url.href);
		await checkPlugin(fixture.url.href);
		await run("session", "stop", "qb");
		await checkDisposalFailures(fixture.url.href);
		await checkRollback(fixture.url.href);
		await checkScopedRegistryPlugin();
		await checkInstalledPlugin(fixture.url.href);
		await checkTimingExample(fixture.url.href);
	},
	async pages() {
		await checkTargets({ run, command, sessions, scratch });
		await checkOpenings({ run, command, sessions, scratch });
		await checkDialogs({ run, command, sessions, scratch });
		await checkObservations({ run, command, sessions, scratch });
		await checkEnvironment({ run, command, sessions, scratch });
		await checkDisplay({ run, command, sessions, scratch });
		await checkImagePoints(scratch);
		await checkDom({ run, command, sessions, scratch });
		await checkTabPolicy({ run, command, sessions, scratch });
	},
	async input() {
		await checkFind({ run, command, sessions, scratch });
		await checkWait({ run, command, sessions, scratch });
		await checkDownload({ run, command, sessions, scratch });
		await checkScroll({ run, command, sessions, scratch });
		await checkKeyboard({ run, command, sessions, scratch });
		await checkPointer({ run, command, sessions, scratch }, daemonEndpoint);
		await checkSnapshot({ run, command, sessions, scratch });
		await checkDiffUrl({ run, command, sessions, scratch });
		await checkImages({ run, command, sessions, scratch });
	},
	async network() {
		await checkNetworkCommands({ run, command, sessions, scratch });
		await checkInterception({ run, command, sessions, scratch });
		await checkStorage({ run, command, sessions, scratch });
		await checkClipboard({ run, command, sessions, scratch });
		await checkHolds({ run, command, sessions, scratch });
		await checkNavigation({ run, command, sessions, scratch });
		await checkPinAndDialogs({ command, scratch });
		await checkConditions({ run, command, sessions, scratch });
	},
};

try {
	const name = Bun.argv[2] as Suite;
	assert(Object.hasOwn(suites, name), `Unknown smoke suite: ${name}`);
	// Offline checks require an empty workspace before the SDK is built.
	if (name === "lifecycle") await checkOfflineQueries();
	await buildFixtureSdk(fixtureSdk, repo);
	console.log(`Running smoke suite: ${name}`);
	await suites[name]();
	console.log(`PASS: smoke suite ${name}`);
} catch (error) {
	await reportSessionLogs(state);
	throw error;
} finally {
	// The suite tracks dozens of sessions, including ones already removed.
	// Avoid launching a CLI per session simultaneously on small runners.
	let clean = true;
	for (const name of sessions) {
		try {
			const { code, out, err } = await command([
				"--json",
				"session",
				"stop",
				name,
			]);
			if (code === 0) continue;
			const failure = out && JSON.parse(out).error;
			if (failure?.code === "SESSION_NOT_FOUND") continue;
			console.error("session stop", name, code, failure?.code ?? err);
		} catch (error) {
			console.error("session stop", name, error);
		}
		clean = false;
	}
	fixture.stop(true);
	if (clean) {
		await rm(scratch, { recursive: true, force: true });
	} else {
		console.error(`测试会话清理失败，保留诊断目录 ${scratch}`);
		process.exitCode = 1;
	}
}
