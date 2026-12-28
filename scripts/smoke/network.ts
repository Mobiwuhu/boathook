// Usage: bun run test:network
// Build the CLI and headers plugin first. Requires Chrome and openssl.
// BOATHOOK_SMOKE_CHROME selects a Chrome executable. All traffic is loopback.
import "@boathook/core/storage";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { lstat, mkdtemp, readdir, readlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { withLanguage } from "@boathook/i18n";
import { sendPayload } from "../../packages/core/src/ipc/client.ts";
import {
	inspectProcess,
	instanceArgument,
} from "../../packages/core/src/runtime/process-identity.ts";
import { namedId } from "../../packages/core/src/session/paths.ts";
import { readSession } from "../../packages/core/src/session/store.ts";
import { storage } from "../../packages/core/src/storage/index.ts";
import { holdWriter } from "../../test/support/hold-writer.ts";
import { setSettings } from "../../test/support/records.ts";
import { checkDriver } from "./driver.ts";
import { buildFixtureSdk } from "./plugin-sdk.ts";

const repo = resolve(import.meta.dir, "../..");
const launcher =
	process.env.BOATHOOK_SMOKE_BINARY ?? join(repo, "dist/boathook");
const scratch = await mkdtemp(join(tmpdir(), "bc-network-smoke-"));
const probe = join(scratch, "probe.ts");
const peer = join(scratch, "network-peer.ts");
const cleanupMarker = join(scratch, "peer-cleanup.txt");
const env = {
	...process.env,
	BOATHOOK_STATE_DIR: join(scratch, "state"),
	BOATHOOK_CHROME_EXECUTABLE:
		process.env.BOATHOOK_SMOKE_CHROME ?? process.env.BOATHOOK_CHROME_EXECUTABLE,
};
const sessions = ["plain", "qa", "qb"];
const headers = ["x-qa-route", "x-qa-enabled", "x-qa-peer"];
const initial = ["preview_fixture", "1", "peer"];
const other = ["alternate_fixture", null, "peer"];
const empty = [null, null, null];
const visits = new Map<string, (string | null)[]>();
type ReceivedHeaders = (string | null)[];

function fixture(tls?: { cert: Bun.BunFile; key: Bun.BunFile }) {
	return Bun.serve<ReceivedHeaders>({
		hostname: "127.0.0.1",
		port: 0,
		tls,
		fetch(request, server) {
			const received = headers.map((name) => request.headers.get(name));
			const { pathname } = new URL(request.url);
			if (pathname === "/service-worker.js") {
				return new Response("self.skipWaiting();", {
					headers: { "content-type": "application/javascript" },
				});
			}
			if (pathname === "/service-worker-check") {
				return new Response(
					`<!doctype html><script>
					  async function check() {
					    await navigator.serviceWorker.register("/service-worker.js").catch(() => {});
					    document.documentElement.dataset.registrations = (await navigator.serviceWorker.getRegistrations()).length;
					  }
					  check();
					</script>`,
					{ headers: { "content-type": "text/html" } },
				);
			}
			if (pathname === "/socket" && server.upgrade(request, { data: received }))
				return;
			if (pathname.startsWith("/page/")) {
				visits.set(pathname, received);
				return new Response(
					"<!doctype html><title>Network fixture</title><button id=ok>OK</button>",
					{
						headers: { "content-type": "text/html" },
					},
				);
			}
			return Response.json(received, {
				headers: { "access-control-allow-origin": "*" },
			});
		},
		websocket: {
			open(socket) {
				socket.send(JSON.stringify(socket.data));
			},
			message(socket, message) {
				socket.send(message);
			},
		},
	});
}

async function command(...args: string[]) {
	const child = Bun.spawn([launcher, ...args], {
		cwd: scratch,
		env,
		stdout: "pipe",
		stderr: "pipe",
	});
	const [code, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	return { code, stdout: stdout.trim(), stderr: stderr.trim() };
}

async function run(...args: string[]) {
	const result = await command("--json", ...args);
	assert.equal(result.code, 0, JSON.stringify({ args, ...result }));
	return JSON.parse(result.stdout).data;
}

const plain = fixture();
let secure: ReturnType<typeof fixture> | undefined;
try {
	const key = join(scratch, "fixture.key");
	const cert = join(scratch, "fixture.crt");
	const generated = Bun.spawnSync([
		"openssl",
		"req",
		"-x509",
		"-newkey",
		"rsa:2048",
		"-nodes",
		"-days",
		"1",
		"-keyout",
		key,
		"-out",
		cert,
		"-subj",
		"/CN=localhost",
		"-addext",
		"subjectAltName=DNS:localhost,IP:127.0.0.1",
	]);
	assert.equal(generated.exitCode, 0, generated.stderr.toString());
	secure = fixture({ cert: Bun.file(cert), key: Bun.file(key) });
	const ports = { http: plain.port, https: secure.port };
	const sdk = join(scratch, "fixture-sdk.mjs");
	await buildFixtureSdk(sdk, repo);
	await Bun.write(
		peer,
		`
import { definePlugin, getLanguage } from ${JSON.stringify(sdk)};
export default definePlugin({
  name: "network-peer", version: "1.0.0",
  create({ command }) {
    let rules;
    return {
      async prepareContext({ capabilities, url, onDispose }) {
        rules = capabilities.networkRules;
        onDispose(() => Bun.write(${JSON.stringify(cleanupMarker)}, new URL(url).pathname));
        await rules.replace([{
        condition: { resourceTypes: ["main_frame", "xmlhttprequest", "websocket"] },
        action: { type: "modifyHeaders", requestHeaders: [
          { header: "x-qa-peer", operation: "set", value: "peer" },
        ] },
        }]);
      },
      commands: [command.inspect({
        name: "language", summary: "Read the request language", run: getLanguage,
      }), command.session({
        name: "clear", summary: "Clear this plugin's rules",
        async run() {
          await rules.replace([]);
          return true;
        },
      })],
    };
  },
});
`,
	);
	await Bun.write(
		probe,
		`
export default async ({ page, context, input }) => {
  const cdp = await context.newCDPSession(page);
  const errors = [];
  try {
    await context.grantPermissions(["local-network-access"], { origin: new URL(page.url()).origin });
    await cdp.send("Security.setIgnoreCertificateErrors", { ignore: true });
    await cdp.send("Network.enable");
    cdp.on("Network.webSocketFrameError", ({ errorMessage }) => errors.push(errorMessage));
    cdp.on("Network.loadingFailed", ({ errorText }) => errors.push(errorText));
    return await page.evaluate(async ({ ports, host, path }) => {
      const url = (scheme, port, path) => scheme + "://" + host + ":" + port + path;
      const fetchHeaders = async (scheme, port) => (await fetch(url(scheme, port, path))).json();
      const handshake = (scheme, port) => new Promise((resolve, reject) => {
        const socket = new WebSocket(url(scheme, port, "/socket"));
        const timeout = setTimeout(() => { socket.close(); reject(new Error("Handshake timed out")); }, 4000);
        socket.onmessage = ({ data }) => { clearTimeout(timeout); socket.close(); resolve(JSON.parse(data)); };
        socket.onerror = () => { clearTimeout(timeout); reject(new Error("Handshake failed for " + scheme + "://" + host)); };
      });
      return Promise.all([
        fetchHeaders("http", ports.http), fetchHeaders("https", ports.https),
        handshake("ws", ports.http), handshake("wss", ports.https),
      ]);
    }, input);
  } catch (error) {
    throw new Error(error.message + " " + errors.join(", "));
  } finally {
    await cdp.detach();
  }
};
`,
	);
	const config = JSON.stringify({
		browser: { serviceWorkers: "block" },
		plugins: [
			{
				id: "headers",
				entry: join(repo, "packages/headers/dist/index.js"),
				options: {
					set: { "x-qa-route": "preview_fixture", "x-qa-enabled": "1" },
				},
			},
			{ id: "network-peer", entry: peer },
		],
	});
	const start = (name: string, ...args: string[]) =>
		run(
			"session",
			"start",
			name,
			"--url",
			`http://127.0.0.1:${ports.http}/page/${name}`,
			...args,
		);
	const session = (name: string, ...args: string[]) =>
		run("--session", name, ...args);
	const changed = (...args: string[]) =>
		session("qa", "plugin", "headers", ...args);
	async function verifyTraffic(
		name: string,
		host: string,
		expected: ReceivedHeaders,
	) {
		const data = await session(
			name,
			"run-code",
			"--filename",
			probe,
			"--input-json",
			JSON.stringify({ ports, host, path: "/headers/localhost" }),
		);
		assert.deepEqual(
			data,
			[expected, expected, expected, expected],
			`HTTP/HTTPS/WS/WSS on ${name} to ${host}`,
		);
	}

	await checkDriver(
		env.BOATHOOK_CHROME_EXECUTABLE,
		new URL("/page/driver", plain.url).href,
	);
	await start("plain");
	assert.deepEqual(visits.get("/page/plain"), empty);
	const configPath = join(scratch, "network-session.json");
	await Bun.write(configPath, config);
	await start("qa", "--config", configPath);
	assert.deepEqual(visits.get("/page/qa"), initial);
	const localConfig = storage().settings(env.BOATHOOK_STATE_DIR).location;
	const updateSettings = (source: string | object) =>
		setSettings(env.BOATHOOK_STATE_DIR, source);
	function stored(name: string) {
		const saved = readSession(
			join(env.BOATHOOK_STATE_DIR, "sessions", namedId(name)),
		);
		assert(saved);
		return saved;
	}
	const help = () => session("qa", "help", "plugin", "headers", "list");
	const pluginLanguage = () =>
		session("qa", "plugin", "network-peer", "language");
	const missingOption = () =>
		command(
			"--json",
			"--session",
			"qa",
			"plugin",
			"headers",
			"replace",
			"--header",
		);
	const activePid = (await run("session", "status", "qa")).pid;
	assert.equal(await pluginLanguage(), "en");
	const englishHelp = (await help()).commands[0];
	const englishError = await missingOption();
	const validation = async () => {
		const result = await command(
			"--json",
			"--session",
			"qa",
			"screenshot",
			"take",
			"--full",
			"--selector",
			"body",
		);
		assert.equal(result.code, 2);
		return JSON.parse(result.stdout).error.message;
	};
	const hover = async () =>
		(await command("--session", "qa", "hover", "#ok")).stdout.trim();
	assert.equal(await hover(), "Hovered #ok");
	assert.match(await validation(), /Choose --full or --selector/);
	updateSettings('{"language":"zh-CN"}');
	assert.equal(await pluginLanguage(), "zh-CN");
	assert.equal(await hover(), "已悬停在 #ok 上");
	assert.match(await validation(), /请选择 --full 或 --selector/);
	const chineseHelp = (await help()).commands[0];
	assert.match((await command("help", "network", "frames")).stdout, /页面/);
	assert.match(
		(await command("--json", "help", "intercept", "add")).stdout,
		/新连接/,
	);
	const chineseError = await missingOption();
	const inspected = await session("qa", "config", "inspect");
	const startup = stored("qa").config;
	assert.equal(startup.revision, inspected.revision);
	assert.deepEqual(startup.browser, {
		headed: false,
		args: [],
		serviceWorkers: "block",
	});
	assert.equal(startup.commands?.timeout, "25s");
	assert.equal(
		startup.commands?.timeout,
		inspected.settings.commands.timeout.value,
	);
	assert(!Object.hasOwn(startup, "language"));
	assert(!Object.hasOwn(startup.session ?? {}, "deleteIfIdleFor"));
	assert.deepEqual(inspected.settings.language, {
		value: "zh-CN",
		policy: "global",
		scope: "global",
		source: localConfig,
		applies: "request",
	});
	assert.equal(inspected.settings.session.stopIfIdleFor.source, "default");
	assert.equal(inspected.settings.browser.args.scope, "session");
	assert.equal(inspected.settings.session.stopIfIdleFor.scope, "session");
	assert.equal(inspected.settings.session.deleteIfIdleFor.value, null);
	assert.equal(inspected.settings.session.deleteIfIdleFor.scope, "global");
	const token = storage()
		.session(env.BOATHOOK_STATE_DIR, namedId("qa"))
		.endpoint()?.token;
	assert(token);
	assert(!JSON.stringify(inspected).includes(token));
	const missingTab = (language: "en" | "zh-CN") =>
		withLanguage(language, () =>
			sendPayload(
				inspected.socketPath,
				{
					command: "snapshot",
					tab: "missing-tab",
					token,
				},
				5_000,
			),
		);
	const [enReply, zhReply] = await Promise.all([
		missingTab("en"),
		missingTab("zh-CN"),
	]);
	assert(!enReply.ok && !zhReply.ok);
	assert.equal(enReply.code, "TAB_NOT_FOUND");
	assert.equal(zhReply.code, enReply.code);
	assert.match(enReply.error, /Tab/);
	assert.match(zhReply.error, /\p{Script=Han}/u);
	assert.equal(chineseHelp.name, englishHelp.name);
	assert.match(englishHelp.description, /[A-Za-z]/);
	assert.match(chineseHelp.description, /\p{Script=Han}/u);
	assert.equal(chineseError.code, englishError.code);
	assert.equal(
		JSON.parse(chineseError.stdout).error.code,
		JSON.parse(englishError.stdout).error.code,
	);
	assert.match(
		JSON.parse(chineseError.stdout).error.message,
		/\p{Script=Han}/u,
	);
	updateSettings({});
	assert.equal(await pluginLanguage(), "en");
	assert.equal((await run("session", "status", "qa")).pid, activePid);
	assert.match(await validation(), /Choose --full or --selector/);
	console.log(
		"PASS: plugin SDK, running session and headers help switch language without changing the daemon, command paths or error codes",
	);
	const lastUsed = async () =>
		(await run("session", "status", "qa")).lastUsedAt;
	const priorUse = await lastUsed();
	assert.ok(priorUse);
	await changed("list");
	await changed("scope", "list");
	for (const argv of [
		["list", "surplus"],
		["scope", "list", "--bad"],
		["replace", "--header"],
	]) {
		const failed = await command(
			"--json",
			"--session",
			"qa",
			"plugin",
			"headers",
			...argv,
		);
		assert.equal(failed.code, 2, failed.stdout);
	}
	assert.equal(await lastUsed(), priorUse);
	await session("qa", "title");
	assert.ok((await lastUsed()) > priorUse);
	const invalid = JSON.parse(config);
	invalid.plugins[0].options.scope = { hostRegex: ["(?=localhost)"] };
	const badConfig = join(scratch, "invalid-session.json");
	await Bun.write(badConfig, JSON.stringify(invalid));
	const active = await run("session", "status", "qa");
	for (const args of [
		["config", "validate"],
		["session", "restart", "qa", "--config"],
	]) {
		const rejected = await command("--json", ...args, badConfig);
		assert.notEqual(rejected.code, 0);
		assert.equal(
			JSON.parse(rejected.stdout).error.code,
			"HEADER_REGEX_UNSUPPORTED",
		);
	}
	assert.equal((await run("session", "status", "qa")).pid, active.pid);
	console.log(
		"PASS: invalid header regex is rejected before stopping the existing daemon",
	);
	await verifyTraffic("qa", "127.0.0.1", initial);
	await verifyTraffic("plain", "127.0.0.1", empty);
	const connections = await session(
		"qa",
		"network",
		"requests",
		"--type",
		"websocket",
	);
	for (const protocol of ["ws:", "wss:"]) {
		const socket = connections.find((item: { url: string }) =>
			item.url.startsWith(protocol),
		);
		assert.equal(socket?.status, 101);
		const events = await session(
			"qa",
			"network",
			"frames",
			socket.id,
			"--direction",
			"received",
		);
		assert.deepEqual(JSON.parse(events.frames[0].content), initial);
	}
	// An APIRequestContext would skip both the headers extension and peer rules.
	const guarded = "**/page/guarded";
	await Bun.write(
		join(scratch, "upstream.ts"),
		"export default async route => route.fulfill({ response: await route.fetch() });",
	);
	await session("qa", "intercept", "add", guarded, "--handler", "upstream.ts");
	const guardedResult = await session(
		"qa",
		"eval",
		"fetch('/page/guarded').then(()=>'sent', ()=>'blocked')",
	);
	assert.equal(guardedResult.text, "blocked");
	assert.equal(
		(await session("qa", "intercept", "list"))[0].lastError.code,
		"FETCH_NOT_ALLOWED",
	);
	assert(!visits.has("/page/guarded"));
	await Bun.write(
		join(scratch, "forward.ts"),
		"export default (route,req) => route.continue({url:new URL('/page/forwarded',req.url()).href,headers:{...req.headers(),'x-probe':'yes'}})",
	);
	await session("qa", "intercept", "add", guarded, "--handler", "forward.ts");
	await session("qa", "eval", "fetch('/page/guarded').then(r=>r.status)");
	assert.deepEqual(visits.get("/page/forwarded"), initial);
	assert(!visits.has("/page/guarded"));
	console.log(
		"PASS: route.continue rewrites through the browser with both header plugins active",
	);
	await session("qa", "intercept", "remove", guarded);
	await session("qa", "eval", "fetch('/page/guarded').then(r=>r.status)");
	assert.deepEqual(visits.get("/page/guarded"), initial);
	console.log(
		"PASS: WS/WSS frames carry the expected handshake fixture, and route.fetch cannot bypass plugin headers",
	);
	const registrations = (name: string) =>
		session(
			name,
			"run-code",
			`await page.goto(input.url);
			return Number(await page.locator("html[data-registrations]").getAttribute("data-registrations"));`,
			"--input-json",
			JSON.stringify({ url: new URL("/service-worker-check", plain.url).href }),
		);
	assert.equal(await registrations("plain"), 1);
	assert.equal(await registrations("qa"), 0);
	console.log(
		"PASS: browser.serviceWorkers blocks page registration while the headers extension handles HTTP and WebSocket traffic",
	);
	const diagnostics = await Promise.all(
		["http", "ws"].map((transport) =>
			command(
				"--json",
				"--session",
				"qa",
				"plugin",
				"headers",
				"verify",
				"--host",
				"127.0.0.1",
				"--transport",
				transport,
			),
		),
	);
	await changed("scope", "add", "--host", "127.0.0.1");
	await changed("replace", "--header", "x-qa-route=alternate_fixture");
	await verifyTraffic("qa", "127.0.0.1", other);
	await verifyTraffic("qa", "localhost", [null, null, "peer"]);
	const before = await changed("list");
	const savedBefore = await session("qa", "config", "inspect");
	// A valid rule reaches Chrome before persistence. Block only the commit
	// and verify both the saved record and actual traffic after compensation.
	const sessionStore = storage().session(env.BOATHOOK_STATE_DIR, namedId("qa"));
	const prior = sessionStore.read();
	assert(prior);
	const releaseWriter = holdWriter(sessionStore.location);
	try {
		const blocked = await command(
			"--json",
			"--session",
			"qa",
			"plugin",
			"headers",
			"replace",
			"--header",
			"x-qa-route=uncommitted_fixture",
		);
		assert.equal(blocked.code, 3, blocked.stdout);
		assert.equal(JSON.parse(blocked.stdout).error.code, "STORAGE_BUSY");
	} finally {
		releaseWriter();
	}
	const restored = sessionStore.read();
	assert.equal(restored?.revision, prior.revision);
	assert.deepEqual(restored?.record, prior.record);
	assert.deepEqual(await changed("list"), before);
	assert.equal((await run("session", "status", "qa")).pid, activePid);
	await verifyTraffic("qa", "127.0.0.1", other);
	console.log(
		"PASS: a busy store preserves the daemon and saved settings and restores HTTP/HTTPS/WS/WSS rules",
	);
	const result = await command(
		"--json",
		"--session",
		"qa",
		"plugin",
		"headers",
		"scope",
		"add",
		"--regex",
		"(?=localhost)",
	);
	assert.equal(
		JSON.parse(result.stdout).error.code,
		"HEADER_REGEX_UNSUPPORTED",
		JSON.stringify(result),
	);
	assert.deepEqual(await changed("list"), before);
	assert.equal(
		(await session("qa", "config", "inspect")).revision,
		savedBefore.revision,
	);
	await changed("scope", "add", "--regex", "(^|\\.)localhost$");
	await changed("scope", "remove", "--host", "127.0.0.1");
	await verifyTraffic("qa", "127.0.0.1", [null, null, "peer"]);
	await verifyTraffic("qa", "localhost", other);
	await start("qb", "--config", configPath);
	assert.deepEqual(visits.get("/page/qb"), initial);
	await session("qa", "plugin", "network-peer", "clear");
	await verifyTraffic("qa", "localhost", ["alternate_fixture", null, null]);
	await verifyTraffic("qb", "localhost", initial);
	await changed("replace", "--header", "x-qa-route=saved_fixture");
	const current = await session(
		"qa",
		"config",
		"inspect",
		"--plugin",
		"headers",
	);
	const { path } = current;
	const saved = stored("qa");
	assert.deepEqual(saved.config.defaulted, startup.defaulted);
	assert.deepEqual(saved.config.browser, startup.browser);
	assert.deepEqual(saved.config.commands, startup.commands);
	assert.deepEqual(
		current.plugin,
		saved.config.plugins.find((spec: { id: string }) => spec.id === "headers"),
	);
	assert.deepEqual(current.plugin.options.set, {
		"x-qa-route": "saved_fixture",
	});
	assert.equal(current.state, "running");
	assert((await lstat(current.socketPath)).isSocket());
	await verifyTraffic("qa", "localhost", ["saved_fixture", null, null]);
	await verifyTraffic("qb", "localhost", initial);
	await run("session", "stop", "qa");
	const stopped = await session(
		"qa",
		"config",
		"inspect",
		"--plugin",
		"headers",
	);
	assert.equal(stopped.state, "stopped");
	assert.equal(stopped.path, path);
	assert.equal(stopped.socketPath, undefined);
	assert.deepEqual(stopped.plugin, current.plugin);
	await run("session", "start", "qa");
	await verifyTraffic("qa", "localhost", ["saved_fixture", null, "peer"]);
	for (const result of diagnostics)
		assert.equal(result.code, 0, JSON.stringify(diagnostics));
	console.log(
		"PASS: first navigation, HTTP/HTTPS/WS/WSS scope, header replacement, saved session options, atomic failure, shared plugin rules, and session reopen",
	);

	// Only the edited plugin stays local when the global list changes.
	updateSettings(config);
	await run("session", "restart", "plain");
	await verifyTraffic("plain", "127.0.0.1", initial);
	await session(
		"plain",
		"plugin",
		"headers",
		"replace",
		"--header",
		"x-qa-route=local",
	);
	updateSettings(
		JSON.stringify({ plugins: JSON.parse(config).plugins.slice(0, 1) }),
	);
	await run("session", "restart", "plain");
	await verifyTraffic("plain", "127.0.0.1", ["local", null, null]);
	const pinned = await session("plain", "config", "inspect");
	assert.deepEqual(pinned.settings.plugins.overrides, ["headers"]);
	const replace = join(scratch, "replace.json");
	await Bun.write(replace, '{"session":{"stopIfIdleFor":"90s"},"plugins":[]}');
	await run("session", "restart", "plain", "--config", replace);
	updateSettings(config);
	assert.equal((await run("session", "restart", "plain")).idleTimeout, 90);
	await verifyTraffic("plain", "127.0.0.1", empty);
	await Bun.write(replace, "{}");
	const reset = await run("session", "restart", "plain", "--config", replace);
	assert.equal(reset.idleTimeout, 0);
	await verifyTraffic("plain", "127.0.0.1", initial);
	const defaults = JSON.parse(config);
	defaults.plugins[0].options.set = { "x-qa-route": "refreshed" };
	defaults.session = { stopIfIdleFor: "10m" };
	updateSettings(JSON.stringify(defaults));
	const toggle = (operation: string) =>
		session("plain", "plugin", operation, "network-peer");
	assert.equal((await toggle("disable")).restarted, true);
	assert.equal((await run("session", "status", "plain")).idleTimeout, 600);
	await verifyTraffic("plain", "127.0.0.1", ["refreshed", null, null]);
	const refreshed = await session("plain", "config", "inspect");
	const persisted = stored("plain").config;
	assert.equal(persisted.revision, refreshed.revision);
	assert.equal(persisted.session?.stopIfIdleFor, "10m");
	assert.equal(
		persisted.session?.stopIfIdleFor,
		refreshed.settings.session.stopIfIdleFor.value,
	);
	assert.deepEqual(refreshed.settings.plugins.overrides, ["network-peer"]);
	updateSettings(config);
	assert.equal((await toggle("disable")).restarted, false);
	assert.equal((await run("session", "status", "plain")).idleTimeout, 600);
	assert.equal((await toggle("enable")).restarted, true);
	assert.equal((await run("session", "status", "plain")).idleTimeout, 0);
	await verifyTraffic("plain", "127.0.0.1", initial);
	console.log(
		"PASS: plugin restarts refresh unpinned defaults while unchanged commands keep the live session",
	);
	updateSettings({});
	console.log(
		"PASS: global plugins follow by ID, edits pin one ID, [] blocks inheritance and {} restores it",
	);

	const { path: qbConfig, socketPath } = await session(
		"qb",
		"config",
		"inspect",
	);
	assert.equal(qbConfig, localConfig);
	const qbKey = namedId("qb");
	const qbStore = storage().session(env.BOATHOOK_STATE_DIR, qbKey);
	const owner = join(
		env.BOATHOOK_STATE_DIR,
		"sessions",
		qbKey,
		"daemon-instance.json",
	);
	const profile = join(env.BOATHOOK_STATE_DIR, "sessions", qbKey, "profile");
	const tabsBeforeDisconnect = qbStore.read()?.tabs;
	assert(tabsBeforeDisconnect);
	const instance = qbStore.endpoint();
	assert(instance);
	assert.deepEqual(await Bun.file(owner).json(), {
		id: instance.id,
		pid: instance.pid,
	});
	const lock = await readlink(join(profile, "SingletonLock"));
	const chromePid = Number(lock.match(/-(\d+)$/)?.[1]);
	assert(
		inspectProcess(chromePid)?.hasArgument(
			instanceArgument(socketPath, instance.id),
		),
	);
	const disconnectedAt = Date.now();
	process.kill(chromePid, "SIGTERM");
	const deadline = performance.now() + 5_000;
	while (existsSync(socketPath)) {
		assert(
			performance.now() < deadline,
			"Daemon did not release the profile after browser disconnect",
		);
		await Bun.sleep(25);
	}
	const disconnected = await run("session", "status", "qb");
	assert.equal(disconnected.state, "stopped");
	assert(Date.parse(disconnected.lastUsedAt) >= disconnectedAt);
	assert(Date.parse(disconnected.lastUsedAt) <= Date.now());
	assert.equal(qbStore.read()?.lastUsedAt, disconnected.lastUsedAt);
	assert.equal(qbStore.endpoint(), null);
	for (const path of [owner, socketPath])
		await assert.rejects(lstat(path), { code: "ENOENT" });
	assert.equal(await Bun.file(cleanupMarker).text(), "/page/qb");
	assert.deepEqual(qbStore.read()?.tabs, tabsBeforeDisconnect);
	console.log(
		"PASS: browser disconnect preserves tabs, cleans up plugins and records the exit time",
	);
} catch (error) {
	const directory = join(scratch, "state/sessions");
	for (const id of await readdir(directory).catch(() => [])) {
		const log = await Bun.file(join(directory, id, "daemon.log"))
			.text()
			.catch(() => "");
		if (log.trim()) console.error(log.trim());
	}
	throw error;
} finally {
	await Promise.all(sessions.map((name) => command("session", "stop", name)));
	await plain.stop(true);
	await secure?.stop(true);
	await rm(scratch, { recursive: true, force: true });
}
