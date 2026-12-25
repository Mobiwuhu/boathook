import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getLanguage } from "@boathook/i18n";
import { z } from "zod";
import { selectBuiltinCommand } from "../packages/core/src/commands/catalog.ts";
import {
	fields,
	localConfigSchema,
} from "../packages/core/src/config/fields.ts";
import {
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
import { writeRecord } from "../packages/core/src/session/store.ts";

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

describe("session configuration", () => {
	const cli = async (args: string[], stdin?: string) => {
		const child = Bun.spawn(
			[
				process.execPath,
				join(import.meta.dir, "../apps/cli/src/boathook.ts"),
				"--json",
				...args,
			],
			{
				cwd: root,
				env: { ...process.env, BOATHOOK_STATE_DIR: root },
				stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const [exit, stdout, stderr] = await Promise.all([
			child.exited,
			child.stdout.text(),
			child.stderr.text(),
		]);
		expect(stdout, stderr).not.toBe("");
		return { exit, out: JSON.parse(stdout) };
	};
	const validate = ["config", "validate", "--config"];
	const config = '{"browser":{"args":[]}}';

	test("reads session JSON from a file or stdin and rejects missing or malformed input", async () => {
		await Bun.write(join(root, "session config.json"), config);
		const [file, stdin, missing, malformed] = await Promise.all([
			cli([...validate, "./session config.json"]),
			cli([...validate, "-"], config),
			cli([...validate, "./missing.json"]),
			cli([...validate, "-"], "{/*comment*/}"),
		]);
		expect(file.exit).toBe(0);
		expect(stdin.exit).toBe(0);
		expect(file.out.data).toEqual(stdin.out.data);
		expect(missing.out.error.code).toBe("INVALID_CONFIG");
		expect(malformed.out.error.code).toBe("INVALID_CONFIG");
	});

	test("shares invalid global configuration diagnostics between validation and startup", async () => {
		await Bun.write(join(root, "session config.json"), config);
		await Bun.write(
			join(root, "config.json"),
			'{"language":"zh-CN","session":{"stopIfIdleFor":"invalid"}}',
		);
		const [rejected, start] = await Promise.all([
			cli([...validate, "./session config.json"]),
			cli(["session", "start", "invalid", "--config", "./session config.json"]),
		]);
		expect(rejected.exit).toBe(2);
		expect(start.exit).toBe(2);
		expect(rejected.out.error).toEqual(start.out.error);
		expect(rejected.out.error).toMatchObject({
			code: "INVALID_CONFIG",
			message: expect.stringContaining("无法读取本机配置"),
		});
	});

	test("an invocation keeps one configuration snapshot while the next sees edits", async () => {
		const file = join(root, "config.json");
		await Bun.write(file, '{"language":"en"}');
		await withLocalConfig(async () => {
			await Bun.write(file, '{"language":"zh-CN"}');
			expect(getLanguage()).toBe("en");
			expect(await readLocalConfig()).toEqual({ language: "en" });
		});
		await withLocalConfig(async () => {
			expect(getLanguage()).toBe("zh-CN");
			expect(await readLocalConfig()).toEqual({ language: "zh-CN" });
		});
	});

	test("the standalone installer uses the global language from JSONC", async () => {
		const unsupported = process.platform === "linux" && process.arch !== "x64";
		const bootstrap = async () => {
			const result = Bun.spawnSync(["bash", "-s", "--", "--latest", "--bad"], {
				stdin: Bun.file(join(import.meta.dir, "../install.sh")),
				env: { ...process.env, LANG: "zh_CN.UTF-8" },
			});
			expect(result.exitCode).toBe(1);
			return result.stderr.toString();
		};
		expect(await bootstrap()).toContain(
			unsupported ? "boathook releases support" : "Usage: bash install.sh",
		);
		await Bun.write(
			join(root, "config.json"),
			'{"nested":{"language":"en"}, /* comment */ "language":\n "zh-CN",}',
		);
		expect(await bootstrap()).toContain(
			unsupported ? "boathook 发行包适用于" : "用法为 bash install.sh",
		);
	});

	test("installation enables retention only for a fresh state directory", async () => {
		const config = join(root, "config.json");
		const initialize = () => {
			const result = Bun.spawnSync([
				"bash",
				"-euc",
				'source "$1"; store="$2"; initialize_local_config',
				"install-test",
				join(import.meta.dir, "../scripts/install-entry.sh"),
				root,
			]);
			expect(result.exitCode).toBe(0);
		};
		initialize();
		const installed = await Bun.file(config).text();
		expect(installed).toContain("//");
		expect(await readLocalConfig()).toEqual({
			language: "en",
			browser: {
				args: ["--disable-features=LocalNetworkAccessChecks"],
			},
			session: { stopIfIdleFor: "1d", deleteIfIdleFor: "7d" },
		});
		// Comment out just the delete rule, leaving a trailing comma.
		const custom = installed.replace(
			'"deleteIfIdleFor"',
			'// "deleteIfIdleFor"',
		);
		await Bun.write(config, custom);
		initialize();
		expect(await Bun.file(config).text()).toBe(custom);
		expect((await readLocalConfig()).session).toEqual({
			stopIfIdleFor: "1d",
		});
		await rm(config);
		await mkdir(join(root, "sessions"));
		initialize();
		expect(await Bun.file(config).exists()).toBe(false);
	});
	test("only explicit local rules enable idle stop and deletion independently", async () => {
		const session = { stopIfIdleFor: "10m", deleteIfIdleFor: "14d" };
		expect((await readLocalConfig()).session).toBeUndefined();
		expect(configInputSchema.safeParse({ session }).success).toBe(false);
		const read = async (value: object) => {
			await Bun.write(
				join(root, "config.json"),
				JSON.stringify({ session: value }),
			);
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
		const inspect = () =>
			inspectSettings(sessionPaths("qa").sessionPath, config);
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
		const source = join(root, "config.json");
		await Bun.write(
			source,
			JSON.stringify({
				session: { maxConcurrentInstances: "unlimited" },
				template: { maxSavedCount: 4 },
			}),
		);
		expect(await readConcurrentSessionLimit()).toBe("unlimited");
		expect(await inspect()).toMatchObject({
			session: { maxConcurrentInstances: { source, value: "unlimited" } },
			template: { maxSavedCount: { source, value: 4 } },
		});
	});

	test("unlimited idle deletion and pinned idle stop disable their timers", async () => {
		const localPath = join(root, "config.json");
		await Bun.write(
			localPath,
			'{"session":{"deleteIfIdleFor":"7d","stopIfIdleFor":"10m"}}',
		);
		expect(await readIdleDeletionMs()).toBe(7 * 24 * 60 * 60 * 1000);
		const config = await resolveConfig({
			session: { stopIfIdleFor: "unlimited" },
		});
		const reopened = await reopenConfig(config, await readLocalConfig());
		expect(reopened.session?.stopIfIdleFor).toBe("unlimited");
		expect(launchSettings(reopened).idleTimeout).toBe(0);
		await Bun.write(localPath, '{"session":{"deleteIfIdleFor":"unlimited"}}');
		expect(await readIdleDeletionMs()).toBeUndefined();
	});

	test("inspects each declared path and distinguishes empty values, snapshots and live settings", async () => {
		const path = join(root, "session.json");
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
			expect(await inspectSettings("session.json", saved)).toMatchObject({
				browser: {
					args: {
						source: config === defaults ? "default" : "session.json",
						overridden: config === explicit,
					},
				},
			});
		}
	});

	test("only startup resolves session defaults, including the ones used for status and inspection", async () => {
		const name = "defaults";
		const paths = sessionPaths(name);
		const { sessionPath } = paths;
		const { stopIfIdleFor } = fields.session;
		const { timeout } = fields.commands;
		try {
			fields.session.stopIfIdleFor = { ...stopIfIdleFor, fallback: "10m" };
			fields.commands.timeout = { ...timeout, fallback: "30s" };
			const config = await resolveConfig({});
			await mkdir(dirname(sessionPath), { recursive: true });
			await writeRecord(sessionPath, { name, config });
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

	test("the declared language default is shared by requests and inspection and stays global", async () => {
		const { language } = fields;
		try {
			fields.language = { ...language, fallback: "zh-CN" };
			await withLocalConfig(async () => {
				const config = await resolveConfig({});
				expect(config).not.toHaveProperty("language");
				expect(getLanguage()).toBe("zh-CN");
				expect(await inspectSettings("session.json", config)).toMatchObject({
					language: { value: "zh-CN", source: "default" },
				});
			});
		} finally {
			fields.language = language;
		}
	});

	test("inspection never combines a daemon revision with another snapshot's overrides", async () => {
		const name = "reading";
		const { sessionPath, socketPath } = sessionPaths(name);
		const before = await resolveConfig({});
		const applied = overridePlugin(before, { id: "headers", enabled: false });
		const later = overridePlugin(applied, { id: "other", enabled: false });
		const save = (config: typeof before) =>
			Bun.write(sessionPath, JSON.stringify({ name, config }));
		const active = spyOn(requests, "running").mockResolvedValue({
			id: name,
			pid: process.pid,
			socketPath,
		});
		const command = spyOn(requests, "sessionCommand");
		try {
			for (const next of [applied, later]) {
				await save(before);
				command.mockImplementationOnce(async () => {
					await save(next);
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
		const inspected = await inspectSettings("session.json", config);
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
		const file = join(root, "config.json");
		const config = await resolveConfig({});
		await Bun.write(
			file,
			'{"language":"zh-CN","session":{"deleteIfIdleFor":"invalid"}}',
		);
		const invalid = await withLocalConfig(() =>
			inspectSettings("session.json", config),
		);
		expect(invalid).toMatchObject({
			language: { value: "zh-CN" },
			session: {
				deleteIfIdleFor: { error: expect.stringContaining("无法读取本机配置") },
			},
		});
		await Bun.write(file, '{"session":{"deleteIfIdleFor":"7d"}}');
		expect(await inspectSettings("session.json", config)).toMatchObject({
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
			await Bun.write(
				join(root, "config.json"),
				JSON.stringify({ session: value }),
			);
			await expect(readLocalConfig()).rejects.toMatchObject({
				code: "INVALID_CONFIG",
			});
		}
	});
	test("resolves Chrome args once, independently of plugin and proxy settings", async () => {
		const local = join(root, "config.json");
		const resolve = (browser: object = {}) =>
			resolveConfig(parseConfigJson(JSON.stringify({ browser })), root);
		const empty = await resolve();
		expect(empty.browser).toEqual({
			args: [],
			headed: false,
			serviceWorkers: "allow",
		});
		const args = ["--disable-features=First,Second", "--window-size=800,600"];
		await Bun.write(local, JSON.stringify({ browser: { args } }));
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
		expect(await inspectSettings("session.json", overridden)).toMatchObject({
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
			await Bun.write(join(root, "config.json"), raw);
			await expect(resolveConfig({ plugins: [] }, root)).rejects.toMatchObject({
				code: "INVALID_CONFIG",
				message: expect.stringContaining("config.json"),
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

	test("allows a project to omit command settings", () => {
		expect(configInputSchema.parse({})).toEqual({});
	});

	test("rejects retired permissions in global and session settings", () => {
		const input = {
			permissions: {
				edit: {
					page: "https://example.test/edit",
					granted: { visible: "#edit" },
					denied: { notVisible: "#edit" },
				},
			},
		};
		for (const schema of [localConfigSchema, configInputSchema]) {
			const result = schema.safeParse(input);
			expect(result.success).toBe(false);
			if (!result.success)
				expect(z.prettifyError(result.error)).toContain("permissions");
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
		await Bun.write(join(root, "config.json"), JSON.stringify(defaults));
		const local = await readLocalConfig();
		const initial = await resolveConfig({}, project, local);
		expect(initial.commands).toEqual({ timeout: "2500ms" });
		expect(initial.login?.check).toBe(join(root, "verify.ts"));
		expect(initial.plugins[0].entry).toBe(join(root, "plugin.ts"));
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
		expect(enabled.plugins[0].entry).toBe(join(root, "plugin.ts"));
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
		const changed = { plugins: [{ ...item, options: { a: 3 } }] };
		const follow = await reopenConfig(initial, changed);
		expect(follow.plugins).toHaveLength(1);
		expect(follow.plugins[0].options).toEqual({ a: 3 });
		expect((await reopenConfig(follow, global)).plugins).toEqual(
			initial.plugins,
		);
		const explicit = await resolveConfig({ plugins: [item] }, root, global);
		const enabled = await changePluginState(initial, item.id, true);
		for (const config of [explicit, enabled]) {
			expect(config.revision).not.toBe(initial.revision);
			expect((await reopenConfig(config, changed)).plugins).toEqual([
				initial.plugins[0],
			]);
		}
		const edited = overridePlugin(initial, {
			...initial.plugins[0],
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
