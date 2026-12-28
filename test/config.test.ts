import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getLanguage } from "@boathook/i18n";
import { z } from "zod";
import { selectBuiltinCommand } from "../packages/core/src/commands/catalog.ts";
import {
	fields,
	localConfigSchema,
} from "../packages/core/src/config/fields.ts";
import {
	showGlobalConfig,
	updateGlobalSetting,
} from "../packages/core/src/config/global.ts";
import {
	applyLocalConfig,
	exportLocalConfig,
	readConcurrentSessionLimit,
	readIdleDeletionMs,
	readLocalConfig,
	withLocalConfig,
} from "../packages/core/src/config/local.ts";
import {
	changePluginState,
	commandTimeoutMs,
	configInputSchema,
	enabledPluginSpecs,
	inspectConfig,
	inspectSettings,
	launchSettings,
	overridePlugin,
	parseConfigJson,
	resolveConfig,
	resolveStartConfig,
	sessionConfigSchema,
	templateConfig,
} from "../packages/core/src/config/session.ts";
import {
	resolveSettings,
	snapshot,
} from "../packages/core/src/config/settings.ts";
import { jsonResponse } from "../packages/core/src/ipc/result.ts";
import {
	commandTimings,
	MAX_TIMEOUT_MS,
} from "../packages/core/src/runtime/timeout.ts";
import { sessionPaths } from "../packages/core/src/session/paths.ts";
import { inspectSessionConfig } from "../packages/core/src/session/queries.ts";
import * as requests from "../packages/core/src/session/request.ts";
import { sessionStore, storage } from "../packages/core/src/storage/index.ts";
import { seedSession, setSettings } from "./support/records.ts";

const sessionLocation = (name = "qa") =>
	sessionStore(sessionPaths(name).dir).location;

const reopenConfig = (
	config: Awaited<ReturnType<typeof resolveConfig>>,
	local: Awaited<ReturnType<typeof readLocalConfig>>,
) => resolveStartConfig(local, {}, config);

const originalState = process.env.BOATHOOK_STATE_DIR;
let root: string;
beforeEach(async () => {
	root = await realpath(await mkdtemp(join(tmpdir(), "boathook-config-")));
	process.env.BOATHOOK_STATE_DIR = root;
});
afterEach(async () => {
	if (originalState === undefined) delete process.env.BOATHOOK_STATE_DIR;
	else process.env.BOATHOOK_STATE_DIR = originalState;
	await rm(root, { recursive: true, force: true });
});

describe("single global setting changes", () => {
	test("keeps BOM, line endings, comments and unrelated values byte for byte", async () => {
		const source =
			'\uFEFF// keep\r\n{\r\n  "browser": {"headed":false, /* arg */ "args":[],},\r\n  "commands": {"timeout": /* units */ "20s",}, // keep\r\n  "plugins": [{"id":"demo","options":{"v":"a=b//c"}}],\r\n}\r\n';
		applyLocalConfig(source, 0);
		await updateGlobalSetting("commands.timeout", "45s");
		const changed = source.replace('"20s"', '"45s"');
		expect((await exportLocalConfig()).source).toBe(changed);
		await updateGlobalSetting("browser.headed");
		const withoutHeaded = changed.replace('"headed":false,', "");
		expect((await exportLocalConfig()).source).toBe(withoutHeaded);
		await updateGlobalSetting("commands.timeout");
		const withoutTimeout = withoutHeaded.replace(
			'"timeout": /* units */ "45s",',
			"",
		);
		expect((await exportLocalConfig()).source).toBe(withoutTimeout);
		await updateGlobalSetting("artifacts.retention.traces", "2d");
		expect((await exportLocalConfig()).source).toBe(
			withoutTimeout.replace(
				"{\r\n",
				'{\r\n  "artifacts": {"retention":{"traces":"2d"}},\r\n',
			),
		);
	});

	test("removes a last key without deleting comments before or after the separating comma", async () => {
		const source = '{"language":"en" /* , */, // ,\n"plugins":[] /*,*/}';
		applyLocalConfig(source, 0);
		await updateGlobalSetting("plugins");
		expect((await exportLocalConfig()).source).toBe(
			'{"language":"en" /* , */ // ,\n /*,*/}',
		);
	});

	test("preserves comments inside unchanged objects and rejects ambiguous paths", async () => {
		const source =
			'{"plugins":[{"id":"demo",/* keep */"options":{}}],"browser":{},"browser":{"headed":false}}';
		applyLocalConfig(source, 0);
		expect(
			await updateGlobalSetting("plugins", '[{"options":{},"id":"demo"}]'),
		).toMatchObject({ changed: false });
		for (const value of [undefined, "true"])
			await expect(
				updateGlobalSetting("browser.headed", value),
			).rejects.toMatchObject({ code: "INVALID_CONFIG" });
		expect(await exportLocalConfig()).toEqual({ source, revision: 1 });
	});

	test("a stale set or unset never overwrites another writer", async () => {
		setSettings(root, { language: "en" });
		await withLocalConfig(async () => {
			setSettings(root, { language: "zh-CN" });
			for (const value of [undefined, "zh-CN"])
				await expect(
					updateGlobalSetting("language", value),
				).rejects.toMatchObject({ code: "STORAGE_CONFLICT" });
		});
		expect(await showGlobalConfig()).toEqual({
			revision: 2,
			settings: { language: "zh-CN" },
		});
	});
});

describe("session configuration", () => {
	test("a template URL is a configured snapshot, never an explicit override or a public value", async () => {
		const url = "https://example.test/private-entry";
		const path = sessionLocation();
		const initial = await resolveConfig({});
		const derived = templateConfig(initial, url);
		expect(initial.defaulted).toContain("session.startUrl");
		for (const current of [
			derived,
			await reopenConfig(derived, {
				session: { startUrl: "https://other.test/" },
			}),
		]) {
			expect(current.session?.startUrl).toBe(url);
			expect(current.defaulted).not.toContain("session.startUrl");
			const view = await inspectSettings(path, current);
			expect(view).toMatchObject({
				session: {
					startUrl: { source: path, configured: true, overridden: false },
				},
			});
			expect(JSON.stringify(view)).not.toContain(url);
		}
	});

	test("an invocation keeps one configuration snapshot while the next sees edits", async () => {
		setSettings(root, { language: "en" });
		await withLocalConfig(async () => {
			setSettings(root, { language: "zh-CN" });
			expect(getLanguage()).toBe("en");
			expect(await readLocalConfig()).toEqual({ language: "en" });
			expect(await exportLocalConfig()).toEqual({
				source: '{"language":"en"}',
				revision: 1,
			});
		});
		await withLocalConfig(async () => {
			expect(getLanguage()).toBe("zh-CN");
			expect(await readLocalConfig()).toEqual({ language: "zh-CN" });
			expect((await exportLocalConfig()).revision).toBe(2);
		});
	});

	test("global settings require a complete JSONC object and valid fields before replacement", async () => {
		const source =
			'{"plugins": [], /* keep me */ "login":{"check":"./check.ts","input":null,},}';
		expect(applyLocalConfig(source, 0)).toBe(1);
		for (const invalid of [
			"",
			"// empty",
			"null",
			"[]",
			"{,}",
			'{"plugins":[,]}',
			"{} {}",
			"{} garbage",
			"{}\0",
			"/*",
			"{} /*",
			"{},",
			'{"language":"\\x65n"}',
			'{"session":{"maxConcurrentInstances":01}}',
			'{"plugins":[{"id":"demo"},{"id":"demo"}]}',
			'{"browser":{"args":["--user-data-dir=bad"]}}',
			'{"session":{"deleteIfIdleFor":"0s"}}',
			'{"unknown":"secret"}',
		]) {
			expect(() => applyLocalConfig(invalid, 1), invalid).toThrow(
				expect.objectContaining({ code: "INVALID_CONFIG" }),
			);
		}
		expect(await exportLocalConfig()).toEqual({ source, revision: 1 });
		expect(() =>
			applyLocalConfig('{"session":{"deleteIfIdleFor":"0s"}}', 1),
		).toThrow("session.deleteIfIdleFor");
		expect((await resolveConfig({}, join(root, "project"))).login).toEqual({
			check: join(root, "check.ts"),
			input: null,
		});
		expect(applyLocalConfig(`${source}\n// edited`, 1)).toBe(2);
		expect(applyLocalConfig("{}", 2)).toBe(3);
		expect(await readLocalConfig()).toEqual({});
	});

	test("only explicit local rules enable idle stop and deletion independently", async () => {
		const session = { stopIfIdleFor: "10m", deleteIfIdleFor: "14d" };
		expect((await readLocalConfig()).session).toBeUndefined();
		expect(configInputSchema.safeParse({ session }).success).toBe(false);
		const read = async (value: object) => {
			setSettings(root, { session: value });
			return (await readLocalConfig()).session;
		};
		expect(await read({})).toEqual({});
		expect(await read({ stopIfIdleFor: "8d" })).toEqual({
			stopIfIdleFor: "8d",
		});
		expect(await read({ deleteIfIdleFor: "30m" })).toEqual({
			deleteIfIdleFor: "30m",
		});
		expect(await read(session)).toEqual({
			stopIfIdleFor: "10m",
			deleteIfIdleFor: "14d",
		});
		expect(
			await read({ stopIfIdleFor: "2h", deleteIfIdleFor: "120m" }),
		).toEqual({
			stopIfIdleFor: "2h",
			deleteIfIdleFor: "120m",
		});
		expect(await read({ stopIfIdleFor: "7d", deleteIfIdleFor: "1d" })).toEqual({
			stopIfIdleFor: "7d",
			deleteIfIdleFor: "1d",
		});
	});
	test("reopens snapshots and inherited settings, and replaces all overrides on explicit input", async () => {
		const local = { session: { stopIfIdleFor: "5m" } };
		const initial = await resolveStartConfig(
			{},
			{ url: "https://cli.test/", headed: false },
		);
		expect(launchSettings(initial).idleTimeout).toBe(0);
		const changed = {
			...local,
			browser: { headed: true, args: ["--lang=fr"] },
		};
		const reopened = await reopenConfig(initial, changed);
		expect(launchSettings(reopened)).toEqual({
			url: "https://cli.test/",
			headed: false,
			idleTimeout: 300,
		});
		expect(reopened.browser?.args).toEqual([]);
		const input = parseConfigJson(
			'{"session":{"stopIfIdleFor":"90s","startUrl":"https://new.test/"},"browser":{"headed":true}}',
		);
		const explicit = await resolveStartConfig(
			{ session: { stopIfIdleFor: "90s" } },
			{ config: input },
			initial,
		);
		expect(launchSettings(explicit)).toEqual({
			url: "https://new.test/",
			headed: true,
			idleTimeout: 90,
		});
		expect(await reopenConfig(explicit, local)).toEqual(explicit);
		const reset = await resolveStartConfig(local, { config: {} }, explicit);
		expect(launchSettings(reset)).toEqual({
			url: undefined,
			headed: false,
			idleTimeout: 300,
		});
		expect(launchSettings(await reopenConfig(reset, {})).idleTimeout).toBe(0);
		expect(
			launchSettings(await resolveStartConfig(local, { editingTemplate: true }))
				.idleTimeout,
		).toBe(86400);
	});

	test("resolves new snapshot fields once, including fields that resolve to no value", () => {
		const group = {
			browser: {
				proxy: fields.browser.proxy,
				timezone: snapshot(z.string(), { fallback: "UTC" }),
				locale: snapshot(z.string()),
			},
		};
		const old = { defaulted: [], overrides: { fields: [] } };
		const proxy = { server: "http://127.0.0.1:8080", enabled: false };
		const first = resolveSettings(
			group,
			{ browser: { timezone: "Asia/Shanghai", proxy } },
			{},
			old,
		);
		expect(first.values).toEqual({ browser: { timezone: "Asia/Shanghai" } });
		expect(first.defaulted.has("browser.locale")).toBe(true);
		expect(resolveSettings(group, {}, {}, old).values).toEqual({
			browser: { timezone: "UTC" },
		});
		const saved = {
			...first.values,
			defaulted: [...first.defaulted],
			overrides: { fields: [...first.pinned] },
		};
		const local = { browser: { timezone: "UTC", locale: "en-US", proxy } };
		expect(resolveSettings(group, local, {}, saved)).toEqual(first);
		expect(resolveSettings(group, local, {}).values).toEqual(local);
	});

	test("quantity limits have global-only defaults and an explicit unlimited value", async () => {
		const config = await resolveConfig({});
		const inspect = () => inspectSettings(sessionLocation(), config);
		expect(await readConcurrentSessionLimit()).toBe(20);
		expect(await inspect()).toMatchObject({
			session: {
				maxConcurrentInstances: {
					scope: "global",
					source: "default",
					value: 20,
				},
			},
			template: {
				maxSavedCount: {
					scope: "global",
					source: "default",
					value: "unlimited",
				},
			},
		});
		for (const value of [0, -1, 1.5, null, "20"]) {
			expect(
				localConfigSchema.safeParse({
					session: { maxConcurrentInstances: value },
				}).success,
			).toBe(false);
			expect(
				localConfigSchema.safeParse({ template: { maxSavedCount: value } })
					.success,
			).toBe(false);
		}
		expect(
			configInputSchema.safeParse({ session: { maxConcurrentInstances: 5 } })
				.success,
		).toBe(false);
		expect(
			configInputSchema.safeParse({ template: { maxSavedCount: 5 } }).success,
		).toBe(false);
		expect(configInputSchema.safeParse({ template: {} }).success).toBe(false);
		const source = storage().settings(root).location;
		setSettings(root, {
			session: { maxConcurrentInstances: "unlimited" },
			template: { maxSavedCount: 4 },
		});
		expect(await readConcurrentSessionLimit()).toBe("unlimited");
		expect(await inspect()).toMatchObject({
			session: { maxConcurrentInstances: { source, value: "unlimited" } },
			template: { maxSavedCount: { source, value: 4 } },
		});
	});

	test("unlimited idle deletion and pinned idle stop disable their timers", async () => {
		setSettings(root, {
			session: { deleteIfIdleFor: "7d", stopIfIdleFor: "10m" },
		});
		expect(await readIdleDeletionMs()).toBe(7 * 24 * 60 * 60 * 1000);
		const config = await resolveConfig({
			session: { stopIfIdleFor: "unlimited" },
		});
		const reopened = await reopenConfig(config, await readLocalConfig());
		expect(reopened.session?.stopIfIdleFor).toBe("unlimited");
		expect(launchSettings(reopened).idleTimeout).toBe(0);
		setSettings(root, { session: { deleteIfIdleFor: "unlimited" } });
		expect(await readIdleDeletionMs()).toBeUndefined();
	});

	test("inspects each declared path and distinguishes empty values, snapshots and live settings", async () => {
		const path = sessionLocation();
		const empty = await resolveConfig({});
		expect(empty).toMatchObject({
			browser: { args: [], headed: false },
			commands: { timeout: "25s" },
		});
		const defaults = await inspectSettings(path, empty);
		expect(defaults).toMatchObject({
			browser: {
				args: {
					value: [],
					source: "default",
					policy: "snapshot",
					overridden: false,
				},
				headed: { value: false },
			},
			session: {
				stopIfIdleFor: { value: null, policy: "follow" },
				deleteIfIdleFor: { policy: "global", applies: "live" },
			},
			commands: { timeout: { value: "25s" } },
		});
		const config = await resolveConfig({
			browser: { args: [] },
			login: { check: "./check", input: { key: "secret" } },
		});
		const cleared = await inspectSettings(path, config);
		expect(cleared).toMatchObject({
			browser: { args: { value: [], source: path, overridden: true } },
			login: { configured: true },
		});
		expect(JSON.stringify(cleared)).not.toContain("secret");
	});

	test("equal browser values retain their distinct sources across a reopen", async () => {
		const input = {
			browser: { args: [], headed: false, serviceWorkers: "allow" as const },
		};
		const defaults = await resolveConfig({}, root);
		const inherited = await resolveConfig({}, root, input);
		const explicit = await resolveConfig(input, root);
		expect(
			new Set([defaults.revision, inherited.revision, explicit.revision]).size,
		).toBe(3);
		for (const config of [defaults, inherited, explicit]) {
			const saved = await reopenConfig(config, { browser: { headed: true } });
			expect(saved).toEqual(config);
			expect(saved.browser).toEqual(input.browser);
			expect(await inspectSettings(sessionLocation(), saved)).toMatchObject({
				browser: {
					args: {
						source: config === defaults ? "default" : sessionLocation(),
						overridden: config === explicit,
					},
				},
			});
		}
	});

	test("only startup resolves session defaults, including the ones used for status and inspection", async () => {
		const name = "defaults";
		const paths = sessionPaths(name);
		const sessionPath = sessionStore(paths.dir).location;
		const { stopIfIdleFor } = fields.session;
		const { timeout } = fields.commands;
		try {
			fields.session.stopIfIdleFor = { ...stopIfIdleFor, fallback: "10m" };
			fields.commands.timeout = { ...timeout, fallback: "30s" };
			const config = await resolveConfig({});
			seedSession(paths.dir, { name, config });
			fields.session.stopIfIdleFor = { ...stopIfIdleFor, fallback: "20m" };
			fields.commands.timeout = timeout;
			const { config: saved } = await requests.requireSession(paths, name);
			expect(saved).toEqual(config);
			expect(saved.session?.stopIfIdleFor).toBe("10m");
			expect(launchSettings(saved).idleTimeout).toBe(600);
			expect(commandTimeoutMs(saved)).toBe(30_000);
			expect(await inspectSettings(sessionPath, saved)).toMatchObject({
				session: {
					stopIfIdleFor: { value: "10m", source: "default", overridden: false },
				},
				commands: { timeout: { value: "30s", source: "default" } },
			});
			const reopened = await reopenConfig(saved, {});
			expect(launchSettings(reopened).idleTimeout).toBe(1200);
			expect(commandTimeoutMs(reopened)).toBe(30_000);
			expect(reopened.revision).not.toBe(saved.revision);
			const reset = await resolveStartConfig({}, { config: {} }, reopened);
			expect(commandTimeoutMs(reset)).toBe(25_000);
		} finally {
			fields.session.stopIfIdleFor = stopIfIdleFor;
			fields.commands.timeout = timeout;
		}
	});

	test("browser requests validate the entire saved session before opening the socket", async () => {
		const name = "invalid-record";
		const { dir } = sessionPaths(name);
		const config = await resolveConfig({});
		for (const invalid of [
			{ commands: { timeout: "0s" } },
			{ plugins: [{ id: "broken", enabled: true }] },
			{ browser: { unknown: false } },
		]) {
			seedSession(dir, {
				name,
				config: { ...config, ...invalid } as typeof config,
			});
			await expect(
				requests.sessionRequest(name, { command: "title" }),
			).rejects.toMatchObject({ code: "SESSION_RECORD_UNREADABLE" });
		}
	});

	test("the declared language default is shared by requests and inspection and stays global", async () => {
		const { language } = fields;
		try {
			fields.language = { ...language, fallback: "zh-CN" };
			await withLocalConfig(async () => {
				const config = await resolveConfig({});
				expect(config).not.toHaveProperty("language");
				expect(getLanguage()).toBe("zh-CN");
				expect(await inspectSettings(sessionLocation(), config)).toMatchObject({
					language: { value: "zh-CN", source: "default" },
				});
			});
		} finally {
			fields.language = language;
		}
	});

	test("inspection never combines a daemon revision with another snapshot's overrides", async () => {
		const name = "reading";
		const { dir, socketPath } = sessionPaths(name);
		const before = await resolveConfig({});
		const applied = overridePlugin(before, { id: "headers", enabled: false });
		const later = overridePlugin(applied, { id: "other", enabled: false });
		const save = (config: typeof before) => seedSession(dir, { name, config });
		const active = spyOn(requests, "running").mockResolvedValue({
			id: name,
			pid: process.pid,
			socketPath,
		});
		const command = spyOn(requests, "sessionCommand");
		try {
			for (const next of [applied, later]) {
				save(before);
				command.mockImplementationOnce(async () => {
					save(next);
					return jsonResponse(inspectConfig(applied));
				});
				const inspection = inspectSessionConfig(name);
				if (next === later) {
					await expect(inspection).rejects.toMatchObject({
						code: "SESSION_BUSY",
					});
				} else {
					expect(await inspection).toMatchObject({
						revision: applied.revision,
						settings: { plugins: { overrides: ["headers"] } },
					});
				}
			}
		} finally {
			command.mockRestore();
			active.mockRestore();
		}
	});

	test("inherits independent retention values and keeps opaque objects intact", async () => {
		const local = {
			artifacts: {
				retention: { default: "7d", screenshots: "3d", videos: "14d" },
			},
			browser: {
				proxy: {
					server: "http://first.test",
					enabled: true,
					username: "a",
					password: "inherited-sensitive-test-value",
				},
			},
			login: {
				check: "./original.ts",
				input: { key: "inherited-sensitive-test-value" },
			},
		};
		const input = {
			artifacts: { retention: { screenshots: "1d" } },
			browser: { proxy: { server: "http://next.test", enabled: true } },
			login: { check: "./new.ts" },
		};
		const config = await resolveConfig(input, root, local);
		expect(config.artifacts?.retention).toEqual({
			default: "7d",
			screenshots: "1d",
			traces: "7d",
			videos: "14d",
		});
		expect(config.browser?.proxy).toEqual(input.browser.proxy);
		expect(config.login).toEqual({ check: join(root, "new.ts") });
		expect(JSON.stringify(config)).not.toContain(
			"inherited-sensitive-test-value",
		);
		expect(await reopenConfig(config, {})).toEqual(config);
		const inspected = await inspectSettings(sessionLocation(), config);
		expect(inspected).toMatchObject({
			artifacts: {
				retention: {
					screenshots: { overridden: true },
					traces: { overridden: false, value: "7d", source: "default" },
					videos: { overridden: false, value: "14d" },
				},
			},
		});
	});

	test("partial replacement drops old overrides before inheriting independent fields", async () => {
		const before = await resolveConfig({
			browser: { args: [] },
			session: { stopIfIdleFor: "90s" },
			plugins: [],
		});
		const global = {
			browser: { args: ["--lang=fr"] },
			session: { stopIfIdleFor: "10m" },
			plugins: [{ id: "demo", enabled: false }],
		};
		const config = { session: { startUrl: "https://new.test/" } };
		const replaced = await resolveStartConfig(global, { config }, before);
		expect(replaced).toEqual(
			await resolveConfig(config, process.cwd(), global),
		);
		expect(replaced.overrides).toEqual({
			fields: ["session.startUrl"],
			plugins: [],
		});
		expect(replaced).toMatchObject(global);
	});

	test("inspection follows the live global policy and retains valid language on errors", async () => {
		const file = storage().settings(root).location;
		const config = await resolveConfig({});
		setSettings(root, {
			language: "zh-CN",
			session: { deleteIfIdleFor: "invalid" },
		});
		const invalid = await withLocalConfig(() =>
			inspectSettings(sessionLocation(), config),
		);
		expect(invalid).toMatchObject({
			language: { value: "zh-CN" },
			session: {
				deleteIfIdleFor: { error: expect.stringContaining("无法读取本机配置") },
			},
		});
		setSettings(root, { session: { deleteIfIdleFor: "7d" } });
		expect(await inspectSettings(sessionLocation(), config)).toMatchObject({
			session: {
				deleteIfIdleFor: {
					value: "7d",
					source: file,
					policy: "global",
					applies: "live",
				},
			},
		});
	});

	test("a declared execution default is independent of the session queue budget", async () => {
		const goto = selectBuiltinCommand("goto", [])?.definition?.defaultTimeoutMs;
		for (const [config, configMs] of [
			[{}, 25_000],
			[{ commands: { timeout: "30s" } }, 30_000],
			[{ commands: { timeout: "1s" } }, 1_000],
			[{ commands: { timeout: "2m" } }, 120_000],
		] as const) {
			const sessionMs = commandTimeoutMs(await resolveStartConfig(config, {}));
			expect(sessionMs).toBe(configMs);
			expect(
				commandTimings({ defaultTimeoutMs: goto, configMs: sessionMs }),
			).toEqual({
				queueMs: configMs,
				executionMs: 65_000,
				responseMs: configMs + 66_000,
			});
			expect(commandTimings({ configMs: sessionMs }).executionMs).toBe(
				configMs,
			);
		}
	});

	test("only an explicit invocation overrides both budgets", () => {
		const opts = { defaultTimeoutMs: 42_000, configMs: 500 };
		expect(commandTimings(opts)).toEqual({
			queueMs: 500,
			executionMs: 42_000,
			responseMs: 43_500,
		});
		for (const cliMs of [100, 90_000])
			expect(commandTimings({ ...opts, cliMs })).toEqual({
				queueMs: cliMs,
				executionMs: cliMs,
				responseMs: cliMs + cliMs + 1000,
			});
		expect(commandTimings({ cliMs: MAX_TIMEOUT_MS }).responseMs).toBe(
			MAX_TIMEOUT_MS,
		);
	});

	test("parses command timeout units and uses command line start options last", async () => {
		const config = parseConfigJson(
			'{"commands":{"timeout":"250ms"},"session":{"startUrl":"https://input.test"},"browser":{"headed":true}}',
		);
		const result = await resolveStartConfig(
			{},
			{ config, headed: false, url: "https://cli.test" },
		);
		expect(launchSettings(result)).toMatchObject({
			url: "https://cli.test",
			headed: false,
		});
		expect(commandTimeoutMs(result)).toBe(250);
		expect(
			commandTimeoutMs(await resolveConfig({ commands: { timeout: "2m" } })),
		).toBe(120_000);
	});

	test("rejects invalid durations and unknown idle settings", async () => {
		for (const value of [
			{ stopIfIdleFor: "0m" },
			{ stopIfIdleFor: "0.5h" },
			{ deleteIfIdleFor: false },
			{ deleteIfIdleFor: "7" },
			{ deleteIfIdleFor: 7 },
			{ deleteIfIdleFor: "9999999999999d" },
			{ stopAfter: "1d" },
			{ removeAfter: "7d" },
		]) {
			setSettings(root, { session: value });
			await expect(readLocalConfig()).rejects.toMatchObject({
				code: "INVALID_CONFIG",
			});
		}
	});
	test("resolves Chrome args once, independently of plugin and proxy settings", async () => {
		const resolve = (browser: object = {}) =>
			resolveConfig(parseConfigJson(JSON.stringify({ browser })), root);
		const empty = await resolve();
		expect(empty.browser).toEqual({
			args: [],
			headed: false,
			serviceWorkers: "allow",
		});
		const args = ["--disable-features=First,Second", "--window-size=800,600"];
		setSettings(root, { browser: { args } });
		const inherited = await resolve({
			proxy: { server: "http://127.0.0.1:8123" },
		});
		expect(inherited.browser?.args).toEqual(args);
		expect(inherited.browser?.proxy?.enabled).toBe(true);
		const override = await resolve({
			args: ["--disable-features=Other"],
		});
		expect(override.browser?.args).toEqual(["--disable-features=Other"]);
		expect((await resolve({ args: [] })).browser?.args).toEqual([]);
		expect((await resolve()).revision).not.toBe(empty.revision);
		expect((await resolve()).revision).not.toEqual(
			(await resolve({ args })).revision,
		);
		expect(
			sessionConfigSchema.parse(JSON.parse(JSON.stringify(inherited))),
		).toEqual(inherited);
		expect(JSON.stringify(inspectConfig(override))).not.toContain(
			"--disable-features",
		);
	});

	test("snapshots the browser context Service Worker policy", async () => {
		const global = localConfigSchema.parse({
			browser: { serviceWorkers: "block" },
		});
		const inherited = await resolveConfig({}, root, global);
		expect(inherited.browser?.serviceWorkers).toBe("block");
		expect((await reopenConfig(inherited, {})).browser?.serviceWorkers).toBe(
			"block",
		);
		const config = parseConfigJson('{"browser":{"serviceWorkers":"allow"}}');
		const overridden = await resolveStartConfig(global, { config }, inherited);
		expect(overridden.browser?.serviceWorkers).toBe("allow");
		expect(await inspectSettings(sessionLocation(), overridden)).toMatchObject({
			browser: {
				serviceWorkers: {
					value: "allow",
					policy: "snapshot",
					overridden: true,
				},
			},
		});
		expect(() =>
			parseConfigJson('{"browser":{"serviceWorkers":"disable"}}'),
		).toThrow("browser.serviceWorkers");
	});

	test("rejects invalid local defaults before starting a browser", async () => {
		for (const raw of [
			"{",
			'{"plugins":[{"id":"headers"},{"id":"headers"}]}',
			'{"browser":{"proxy":{"server":"invalid"}}}',
			'{"browser":{"args":["--user-data-dir=bad"]}}',
		]) {
			setSettings(root, raw);
			await expect(resolveConfig({ plugins: [] }, root)).rejects.toMatchObject({
				code: "INVALID_CONFIG",
				message: expect.stringContaining(storage().settings(root).location),
			});
		}
	});

	test("rejects malformed and managed Chrome switches", () => {
		for (const arg of [
			"--",
			"https://example.com",
			"--a --b",
			"--x=one\ntwo",
			"--flag=\0",
			"--user-data-dir=/tmp",
			"--profile-directory=X",
			"--boathook-instance=abc",
			"--remote-debugging-pipe",
			"--remote-debugging-port=0",
			"--headless",
			"--proxy-server=bad",
			"--user-agent=bad",
		]) {
			expect(() =>
				parseConfigJson(JSON.stringify({ browser: { args: [arg] } })),
			).toThrow("browser.args");
		}
	});

	test("rejects malformed JSON", () => {
		expect(() => parseConfigJson("invalid JSON")).toThrow(
			"Please provide valid configuration JSON",
		);
	});
	test("reports the invalid field", () => {
		expect(() =>
			parseConfigJson(
				JSON.stringify({ artifacts: { retention: { traces: "later" } } }),
			),
		).toThrow("artifacts.retention.traces");
	});

	test("unknown settings are identified at the global and session boundaries", () => {
		for (const schema of [localConfigSchema, configInputSchema]) {
			const result = schema.safeParse({ browsre: {} });
			expect(result.success).toBe(false);
			if (!result.success)
				expect(z.prettifyError(result.error)).toContain("browsre");
		}
	});

	test("preserves validated settings in the session snapshot", async () => {
		const commands = {
			environments: {
				staging: {
					loginUrl: "https://example.test/login",
					userEnvVar: "STAGING_USER",
					passEnvVar: "STAGING_PASS",
					successCondition: { urlPattern: "^https://example.test/dashboard$" },
				},
			},
			artifacts: {
				retention: {
					default: "7d",
					screenshots: "2d",
					traces: "14d",
					videos: "30d",
				},
			},
			commands: { timeout: "2500ms" },
		};
		const config = await resolveConfig(
			parseConfigJson(
				JSON.stringify({
					...commands,
					login: { check: "./verify.ts" },
					browser: {
						proxy: { server: "http://127.0.0.1:9876", enabled: false },
					},
				}),
			),
			root,
		);
		expect(
			sessionConfigSchema.parse(JSON.parse(JSON.stringify(config))),
		).toMatchObject({
			projectDir: root,
			...commands,
			login: { check: join(root, "verify.ts") },
			browser: { proxy: { server: "http://127.0.0.1:9876", enabled: false } },
		});
	});

	test("snapshots global settings and resolves paths against the input that supplied them", async () => {
		const project = join(root, "project");
		await mkdir(project);
		for (const dir of [project, root])
			await Bun.write(join(dir, "plugin.ts"), "export default {};");
		const defaults = {
			language: "zh-CN",
			commands: { timeout: "2500ms" },
			browser: {
				headed: true,
				args: ["--lang=en"],
				proxy: { server: "http://localhost:9000" },
			},
			login: { check: "./verify.ts" },
			plugins: [{ id: "demo", entry: "./plugin.ts" }],
			session: {
				startUrl: "https://example.org/",
				stopIfIdleFor: "90s",
				deleteIfIdleFor: "1d",
			},
		};
		setSettings(root, defaults);
		const local = await readLocalConfig();
		const initial = await resolveConfig({}, project, local);
		expect(initial.commands).toEqual({ timeout: "2500ms" });
		expect(initial.login?.check).toBe(join(root, "verify.ts"));
		expect(initial.plugins[0]?.entry).toBe(join(root, "plugin.ts"));
		expect(launchSettings(initial)).toEqual({
			url: defaults.session.startUrl,
			headed: true,
			idleTimeout: 90,
		});
		const reopened = await reopenConfig(initial, {});
		expect(reopened).toMatchObject({
			browser: initial.browser,
			login: initial.login,
			commands: initial.commands,
			session: { startUrl: defaults.session.startUrl },
			plugins: [],
		});
		const replacement = await resolveConfig(
			configInputSchema.parse({
				browser: { args: [] },
				commands: { timeout: "1s" },
				login: defaults.login,
				plugins: defaults.plugins,
			}),
			project,
			local,
		);
		expect(replacement).toMatchObject({
			browser: { args: [], proxy: initial.browser?.proxy },
			commands: { timeout: "1s" },
			login: { check: join(project, "verify.ts") },
			plugins: [{ entry: join(project, "plugin.ts") }],
		});
		expect(await reopenConfig(replacement, local)).toEqual(replacement);
		const disabled = await resolveConfig({}, project, {
			plugins: [{ id: "demo", entry: "./plugin.ts", enabled: false }],
		});
		const pinned = await changePluginState(disabled, "demo", false);
		const enabled = await changePluginState(pinned, "demo", true);
		expect(enabled.plugins[0]?.entry).toBe(join(root, "plugin.ts"));
	});

	test("follows global plugins by ID until a session selects, edits or disables that ID", async () => {
		const item = {
			id: "demo",
			entry: "./demo.ts",
			enabled: true,
			options: { a: 1, b: 2 },
		};
		const peer = { id: "peer", enabled: false };
		const global = { plugins: [item, peer] };
		await Bun.write(join(root, "demo.ts"), "export default {};");
		const initial = await resolveConfig({}, root, global);
		const [inherited] = initial.plugins;
		if (!inherited) throw new Error("Missing inherited plugin");
		const changed = { plugins: [{ ...item, options: { a: 3 } }] };
		const follow = await reopenConfig(initial, changed);
		expect(follow.plugins).toHaveLength(1);
		expect(follow.plugins[0]?.options).toEqual({ a: 3 });
		expect((await reopenConfig(follow, global)).plugins).toEqual(
			initial.plugins,
		);
		const explicit = await resolveConfig({ plugins: [item] }, root, global);
		const enabled = await changePluginState(initial, item.id, true);
		for (const config of [explicit, enabled]) {
			expect(config.revision).not.toBe(initial.revision);
			expect((await reopenConfig(config, changed)).plugins).toEqual([
				inherited,
			]);
		}
		const edited = overridePlugin(initial, {
			...inherited,
			options: { local: true },
		});
		expect(
			(await reopenConfig(edited, changed)).plugins.map((p) => p.options),
		).toEqual([{ local: true }]);
		const disabled = await resolveConfig(
			{ plugins: [{ id: item.id, enabled: false }] },
			root,
			global,
		);
		expect((await reopenConfig(disabled, changed)).plugins).toEqual([
			{ id: item.id, enabled: false },
		]);
		const empty = await resolveConfig({ plugins: [] }, root, changed);
		expect((await reopenConfig(empty, global)).plugins).toEqual([]);
		const skipped = await resolveConfig(
			{ plugins: [{ ...item, entry: "./absent.ts" }] },
			root,
			changed,
		);
		expect((await reopenConfig(skipped, global)).plugins).toEqual([peer]);
	});

	test("retains disabled plugin settings and resolves the entry when enabled", async () => {
		const config = await resolveConfig(
			parseConfigJson(
				JSON.stringify({
					plugins: [
						{
							id: "session-plugin",
							entry: "./session-plugin.ts",
							enabled: false,
							options: { mode: "preview" },
						},
					],
				}),
			),
			root,
		);
		expect(enabledPluginSpecs(config)).toEqual([]);
		const entry = join(root, "session-plugin.ts");
		await expect(
			changePluginState(config, "session-plugin", true),
		).rejects.toMatchObject({ code: "PLUGIN_ENTRY_NOT_FOUND" });
		await Bun.write(entry, "export default {};");
		const enabled = await changePluginState(config, "session-plugin", true);
		expect(enabledPluginSpecs(enabled)).toMatchObject([
			{
				id: "session-plugin",
				entry,
				enabled: true,
				options: { mode: "preview" },
			},
		]);
		expect(await changePluginState(enabled, "session-plugin", true)).toBe(
			enabled,
		);
		const disabled = await changePluginState(enabled, "session-plugin", false);
		expect(inspectConfig(disabled, "session-plugin")).toMatchObject({
			plugin: {
				entry,
				enabled: false,
				options: { mode: "preview" },
			},
		});
	});

	test("defaults saved plugin entries to enabled", async () => {
		const config = await resolveConfig({ plugins: [] }, root);
		const parsed = sessionConfigSchema.parse({
			...config,
			plugins: [
				{ id: "session-plugin", entry: join(root, "session-plugin.ts") },
			],
		});
		expect(enabledPluginSpecs(parsed)).toMatchObject([
			{ id: "session-plugin", enabled: true },
		]);
	});

	test.each([
		{ url: "https://example.com" },
		{ headed: true },
		{ timeout: 2500 },
		{ browser: { chrome: { args: [] } } },
		{ commands: { timeout: 2500 } },
		{ commands: { timeout: "0s" } },
		{ commands: { timeout: "2147483648ms" } },
		{ commands: { timeout: "30" } },
		{ language: "zh-CN" },
		{ session: { deleteIfIdleFor: "1d" } },
		{ session: { stopIfIdleFor: "0s" } },
		{ session: { stopIfIdleFor: "1.5s" } },
		{ session: { stopIfIdleFor: 90 } },
		{ plugins: [{ id: "headers" }, { id: "headers" }] },
		{ browser: "firefox" },
		{ proxy: { server: "http://127.0.0.1:9876" } },
		{ playwright: { launchOptions: { executablePath: "./fake-browser" } } },
	])("rejects fields outside the project schema: %j", (config) => {
		expect(configInputSchema.safeParse(config).success).toBe(false);
	});
});
