import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	changePluginState,
	configInputSchema,
	enabledPluginSpecs,
	inspectConfig,
	parseConfigJson,
	readLocalConfig,
	resolveConfig,
	sessionConfigSchema,
} from "../packages/core/src/config/session.ts";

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
		expect((await readLocalConfig()).session).toEqual({
			stopAfter: 86_400_000,
			removeAfter: 604_800_000,
		});
		const custom = '{"browser":{"chrome":{"args":[]}}}';
		await Bun.write(config, custom);
		initialize();
		expect(await Bun.file(config).text()).toBe(custom);
		await rm(config);
		await mkdir(join(root, "sessions"));
		initialize();
		expect(await Bun.file(config).exists()).toBe(false);
	});
	test("only the local session section supplies idle stop and removal defaults", async () => {
		const session = { stopAfter: "10m", removeAfter: "14d" };
		expect((await readLocalConfig()).session).toBeUndefined();
		expect(configInputSchema.safeParse({ session }).success).toBe(false);
		const write = (value: object) =>
			Bun.write(join(root, "config.json"), JSON.stringify({ session: value }));
		await write({});
		expect((await readLocalConfig()).session).toEqual({
			stopAfter: 86_400_000,
			removeAfter: 604_800_000,
		});
		await write({ stopAfter: "10m" });
		expect((await readLocalConfig()).session).toEqual({
			stopAfter: 600_000,
			removeAfter: 604_800_000,
		});
		await write(session);
		expect((await readLocalConfig()).session).toEqual({
			stopAfter: 600_000,
			removeAfter: 1_209_600_000,
		});
		await write({ stopAfter: "30d", removeAfter: false });
		expect((await readLocalConfig()).session?.removeAfter).toBe(false);
		for (const value of [
			{ stopAfter: "0m" },
			{ stopAfter: "0.5h" },
			{ stopAfter: "7d" },
			{ stopAfter: "8d" },
			{ removeAfter: true },
			{ removeAfter: "1d" },
			{ stopAfter: "2h", removeAfter: "120m" },
			{ stopAfter: "1d", removeAfter: "10m" },
			{ removeAfter: "7" },
			{ removeAfter: 7 },
			{ removeAfter: "9999999999999d" },
			{ remove: "7d" },
		]) {
			await write(value);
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
		expect(empty.chrome).toBeUndefined();
		const args = ["--disable-features=First,Second", "--window-size=800,600"];
		await Bun.write(local, JSON.stringify({ browser: { chrome: { args } } }));
		const inherited = await resolve({
			proxy: { server: "http://127.0.0.1:8123" },
		});
		expect(inherited.chrome?.args).toEqual(args);
		expect(inherited.proxy?.enabled).toBe(true);
		const override = await resolve({
			chrome: { args: ["--disable-features=Other"] },
		});
		expect(override.chrome?.args).toEqual(["--disable-features=Other"]);
		expect((await resolve({ chrome: { args: [] } })).chrome?.args).toEqual([]);
		expect((await resolve()).revision).not.toBe(empty.revision);
		expect((await resolve()).revision).toEqual(
			(await resolve({ chrome: { args } })).revision,
		);
		expect(
			sessionConfigSchema.parse(JSON.parse(JSON.stringify(inherited))),
		).toEqual(inherited);
		expect(JSON.stringify(inspectConfig(override))).not.toContain(
			"--disable-features",
		);
	});

	test("rejects invalid local defaults before starting a browser", async () => {
		for (const raw of [
			"{",
			'{"plugins":[]}',
			'{"browser":{"chrome":{"args":["--user-data-dir=bad"]}}}',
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
				parseConfigJson(
					JSON.stringify({ browser: { chrome: { args: [arg] } } }),
				),
			).toThrow("browser.chrome.args");
		}
	});

	test("rejects malformed JSON", () => {
		expect(() => parseConfigJson("invalid JSON")).toThrow(
			"请输入有效的配置 JSON",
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
		expect(configInputSchema.parse({})).toEqual({ plugins: [] });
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

			permissions: {
				reports: {
					page: "https://example.test/reports",
					granted: { visible: "main" },
					denied: { textContains: "Denied" },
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
			timeout: 2500,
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
			commands,
			login: { check: join(root, "verify.ts") },
			proxy: { server: "http://127.0.0.1:9876", enabled: false },
		});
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
		{ browser: "firefox" },
		{ proxy: { server: "http://127.0.0.1:9876" } },
		{ playwright: { launchOptions: { executablePath: "./fake-browser" } } },
	])("rejects fields outside the project schema: %j", (config) => {
		expect(configInputSchema.safeParse(config).success).toBe(false);
	});
});
