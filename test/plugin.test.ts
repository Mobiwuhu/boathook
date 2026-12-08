import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type BoathookPlugin,
	type NetworkRules,
	PLUGIN_API_VERSION,
} from "@boathook/plugin-sdk";
import type { BrowserContext, Page } from "playwright";
import { BUILTIN_COMMANDS } from "../packages/core/src/commands/catalog.ts";
import { resolveConfig } from "../packages/core/src/config/session.ts";
import { parseRequest } from "../packages/core/src/ipc/protocol.ts";
import {
	createEmptyRegistry,
	getPluginSessionState,
	loadPlugins,
	runAfterHooks,
	runBeforeHooks,
	runCleanupHooks,
	validatePlugin,
} from "../packages/core/src/plugins/loader.ts";
import { createSessionPlugins } from "../packages/core/src/plugins/registry.ts";

async function invokeSessionPlugin(
	host: Awaited<ReturnType<typeof createSessionPlugins>>,
	context: BrowserContext,
	name: string,
	args: string[] = [],
) {
	const sessionCommand = host.sessionCommands.get(name);
	if (sessionCommand) return sessionCommand(args, context);
	const registered = host.registry.commands.get(name);
	const command = registered?.command;
	if (command?.scope !== "session" || !command.handler)
		throw new Error(`Missing test command ${name}`);
	const plugin = host.pluginContext(registered.plugin);
	if (!plugin) throw new Error(`Missing test plugin ${registered.plugin}`);
	return command.handler({
		args,
		context,
		request: {},
		config: null,
		...plugin,
	});
}

describe("saving plugin options", () => {
	test.each([
		"saved",
		"undone",
		"rollback-failed",
	] as const)("keeps raw settings separate from runtime options when %s", async (outcome) => {
		const root = mkdtempSync(join(tmpdir(), "boathook-config-rollback-"));
		try {
			const entry = join(root, "fixture.js");
			writeFileSync(
				entry,
				`
				import { z } from ${JSON.stringify(import.meta.resolve("incur"))};
				let value;
				export default { name: "fixture", apiVersion: ${PLUGIN_API_VERSION}, version: "0.0.1",
					optionsSchema: z.strictObject({ value: z.string().transform(Number) }),
					hooks: {
						async init({ options }) { value = options.value; },
						async updateOptions({ options }) {
							const previous = value;
							value = options.value;
							return async () => {
								if (${outcome === "rollback-failed"}) throw Error("cannot restore");
								value = previous;
							};
						},
					},
					commands: [
						{ name: "append", summary: "Append digits", scope: "session",
							async configure([digits], storedOptions) {
								storedOptions.value = storedOptions.value.concat(digits);
								return { options: storedOptions, data: storedOptions.value };
							},
						},
						{ name: "read", summary: "Read", scope: "session",
							async handler() { return { ok: true, format: "json", data: value }; },
						},
					],
				};`,
			);
			const config = await resolveConfig(
				{
					plugins: [
						{ id: "fixture", entry, enabled: true, options: { value: "007" } },
					],
				},
				root,
			);
			const host = await createSessionPlugins(config, {}, async (next) => {
				expect(next.plugins[0]?.options).toEqual({ value: "00705" });
				if (outcome !== "saved") throw Error("cannot write session");
			});
			await host.initialize();
			const context = {} as BrowserContext;
			const invoke = (name: string, args?: string[]) =>
				invokeSessionPlugin(host, context, name, args);
			const expected = {
				saved: { ok: true, format: "json", data: "00705" },
				undone: { ok: false, error: "cannot write session" },
				"rollback-failed": { ok: false, code: "CONFIG_ROLLBACK_FAILED" },
			};
			expect(await invoke("fixture:append", ["05"])).toMatchObject(
				expected[outcome],
			);
			expect(host.pluginContext("fixture")?.options).toEqual({
				value: outcome === "saved" ? 705 : 7,
			});
			expect(config.plugins[0]?.options).toEqual({ value: "007" });
			expect(await invoke("fixture:read")).toEqual({
				ok: true,
				format: "json",
				data: outcome === "undone" ? 7 : 705,
			});
			if (outcome === "rollback-failed")
				expect(await invoke("fixture:append", ["06"])).toMatchObject({
					ok: false,
					code: "RESTART_REQUIRED",
				});
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("headers capabilities", () => {
	test.each([
		false,
		true,
	])("can query and prepare tabs without observation (networkRules=%s)", async (networkRules) => {
		const entry = join(import.meta.dir, "../packages/headers/src/index.ts");
		const config = await resolveConfig(
			{ plugins: [{ id: "headers", entry }] },
			import.meta.dir,
		);
		const persist = mock(async () => {});
		const host = await createSessionPlugins(config, {}, persist);
		const context = {} as BrowserContext;
		const replace = mock<NetworkRules["replace"]>(async () => {});
		await host.prepareContext(context, {
			networkRules: networkRules
				? { forPlugin: () => ({ replace }) }
				: undefined,
		});
		await host.preparePage({} as Page);
		const invoke = (name: string, args?: string[]) =>
			invokeSessionPlugin(host, context, `headers:${name}`, args);
		const list = await invoke("list");
		expect(list.ok && list.data).toEqual({
			scope: "all",
			names: [],
			version: 1,
			capabilities: { networkRules, networkObservation: false },
		});
		expect(await invoke("verify")).toMatchObject({
			ok: false,
			code: "NETWORK_OBSERVATION_UNAVAILABLE",
		});
		const updated = await invoke("replace", ["--header", "x-qa-route=fixture"]);
		if (networkRules) {
			expect(updated.ok).toBe(true);
			expect(replace).toHaveBeenCalledTimes(2);
			expect(persist).toHaveBeenCalledTimes(1);
		} else {
			expect(updated).toMatchObject({
				ok: false,
				code: "NETWORK_RULES_UNAVAILABLE",
			});
			expect(persist).not.toHaveBeenCalled();
			expect(await invoke("list")).toEqual(list);
		}
	});

	test("requires network rules to start with configured request headers", async () => {
		const entry = join(import.meta.dir, "../packages/headers/src/index.ts");
		const config = await resolveConfig(
			{
				plugins: [
					{
						id: "headers",
						entry,
						options: { set: { "x-qa-route": "fixture" } },
					},
				],
			},
			import.meta.dir,
		);
		const host = await createSessionPlugins(config, {}, async () => {});
		await expect(
			host.prepareContext({} as BrowserContext),
		).rejects.toMatchObject({
			code: "NETWORK_RULES_UNAVAILABLE",
		});
	});
});

// ── validatePlugin ──────────────────────────────────────────────────

describe("validatePlugin", () => {
	test("accepts a valid plugin with commands and hooks", () => {
		const plugin: BoathookPlugin = {
			apiVersion: PLUGIN_API_VERSION,
			name: "test-plugin",
			version: "1.0.0",
			commands: [
				{
					name: "greet",
					summary: "Say hello",
					scope: "page",
					usage: "boathook --session NAME plugin test-plugin greet",
					handler: async () => ({ ok: true, data: "hello" }),
				},
			],
			hooks: {
				init: async () => {},
				cleanup: async () => {},
			},
		};
		const result = validatePlugin(plugin, "/fake/path.ts");
		expect(typeof result).toBe("object");
		expect((result as BoathookPlugin).name).toBe("test-plugin");
	});

	test("accepts a minimal plugin with no commands or hooks", () => {
		const result = validatePlugin(
			{ name: "minimal", version: "0.1.0", apiVersion: PLUGIN_API_VERSION },
			"/fake/path.ts",
		);
		expect(typeof result).toBe("object");
	});

	test("rejects null", () => {
		const result = validatePlugin(null, "/fake/path.ts");
		expect(typeof result).toBe("string");
		expect(result).toContain("does not export an object");
	});

	test("rejects non-object", () => {
		const result = validatePlugin("not an object", "/fake/path.ts");
		expect(typeof result).toBe("string");
	});

	test("rejects missing name", () => {
		const result = validatePlugin({ version: "1.0.0" }, "/fake/path.ts");
		expect(typeof result).toBe("string");
		expect(result).toContain("missing a 'name'");
	});

	test("rejects empty name", () => {
		const result = validatePlugin(
			{ name: "", version: "1.0.0" },
			"/fake/path.ts",
		);
		expect(typeof result).toBe("string");
		expect(result).toContain("missing a 'name'");
	});

	test("rejects missing version", () => {
		const result = validatePlugin({ name: "foo" }, "/fake/path.ts");
		expect(typeof result).toBe("string");
		expect(result).toContain("missing a 'version'");
	});

	test("rejects commands that are not an array", () => {
		const result = validatePlugin(
			{ name: "foo", version: "1.0.0", commands: "bad" },
			"/fake/path.ts",
		);
		expect(typeof result).toBe("string");
		expect(result).toContain("'commands' must be an array");
	});

	test("rejects command missing handler", () => {
		const result = validatePlugin(
			{
				name: "foo",
				version: "1.0.0",
				commands: [{ name: "cmd", summary: "s", usage: "u" }],
			},
			"/fake/path.ts",
		);
		expect(typeof result).toBe("string");
		expect(result).toContain("missing a 'handler'");
	});

	test("rejects command missing summary", () => {
		const result = validatePlugin(
			{
				name: "foo",
				version: "1.0.0",
				commands: [
					{
						name: "cmd",
						usage: "u",
						handler: async () => ({ ok: true, data: "" }),
					},
				],
			},
			"/fake/path.ts",
		);
		expect(typeof result).toBe("string");
		expect(result).toContain("missing a 'summary'");
	});

	test("rejects hooks that are not an object", () => {
		const result = validatePlugin(
			{ name: "foo", version: "1.0.0", hooks: "bad" },
			"/fake/path.ts",
		);
		expect(typeof result).toBe("string");
		expect(result).toContain("'hooks' must be an object");
	});

	test("rejects hook that is not a function", () => {
		const result = validatePlugin(
			{ name: "foo", version: "1.0.0", hooks: { init: "not a function" } },
			"/fake/path.ts",
		);
		expect(typeof result).toBe("string");
		expect(result).toContain("hooks.init must be a function");
	});

	test.each([
		{
			command: { handler: async () => ({ ok: true, data: "" }) },
			message: "requires a session or page scope",
		},
		{
			command: { scope: "page", configure: async () => ({}) },
			message: "requires session scope",
		},
		{
			command: {
				scope: "session",
				handler: async () => ({}),
				configure: async () => ({}),
			},
			message: "requires exactly one handler",
		},
	])("validates the command's handler and scope: $message", ({
		command,
		message,
	}) => {
		const result = validatePlugin(
			{
				name: "foo",
				version: "1.0.0",
				apiVersion: PLUGIN_API_VERSION,
				commands: [{ name: "cmd", summary: "s", ...command }],
			},
			"/fake/path.ts",
		);
		expect(typeof result).toBe("string");
		expect(result).toContain(message);
	});
});

// ── loadPlugins ─────────────────────────────────────────────────────

describe("loadPlugins", () => {
	let tmpDir: string;

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "boathook-plugin-test-"));
	});

	afterEach(() => {
		rmSync(tmpDir, { recursive: true, force: true });
	});

	function writePlugin(filename: string, content: string): string {
		const path = join(tmpDir, filename);
		writeFileSync(path, content);
		return path;
	}

	test("loads a valid plugin from a .ts file", async () => {
		const path = writePlugin(
			"good-plugin.ts",
			`export default {
				name: "good",
				version: "1.0.0",
				commands: [{
					name: "test-cmd",
					summary: "A test command",
					scope: "page",
					usage: "boathook --session NAME plugin good test-cmd",
					handler: async () => ({ ok: true, data: "works" }),
				}],
			};`,
		);

		const { registry, errors } = await loadPlugins(
			[path],
			null,
			BUILTIN_COMMANDS,
		);

		expect(errors).toHaveLength(0);
		expect(registry.plugins.has("good")).toBe(true);
		expect(registry.commands.has("test-cmd")).toBe(true);
	});

	test("registers plugin-provided custom reporters", async () => {
		const path = writePlugin(
			"reporter-plugin.ts",
			`export default {
				name: "reporters",
				version: "1.0.0",
				reporters: [{
					name: "teamcity",
					render: ({ flowName }) => ".tc " + flowName,
				}],
			};`,
		);

		const { registry, errors } = await loadPlugins(
			[path],
			null,
			BUILTIN_COMMANDS,
		);

		expect(errors).toHaveLength(0);
		expect(registry.reporters.get("teamcity")?.plugin).toBe("reporters");
	});

	test("reports error for non-existent file", async () => {
		const { registry, errors } = await loadPlugins(
			["/nonexistent/plugin.ts"],
			null,
			BUILTIN_COMMANDS,
		);

		expect(errors.length).toBeGreaterThan(0);
		expect(errors[0]).toContain("Failed to load plugin");
		expect(registry.plugins.size).toBe(0);
	});

	test("rejects plugin commands that collide with built-in commands", async () => {
		const path = writePlugin(
			"collide-builtin.ts",
			`export default {
				name: "collider",
				version: "1.0.0",
				commands: [{
					name: "goto",
					summary: "Override goto",
					scope: "page",
					usage: "boathook --session NAME plugin collider goto",
					handler: async () => ({ ok: true, data: "nope" }),
				}],
			};`,
		);

		const { registry, errors } = await loadPlugins(
			[path],
			null,
			BUILTIN_COMMANDS,
		);

		expect(errors.length).toBeGreaterThan(0);
		expect(errors[0]).toContain("conflicts with a built-in command");
		expect(registry.commands.has("goto")).toBe(false);
		// Plugin itself is still registered (only the colliding command is skipped)
		expect(registry.plugins.has("collider")).toBe(true);
	});

	test("rejects plugin reporters that collide with built-in reporters", async () => {
		const path = writePlugin(
			"reporter-collision.ts",
			`export default {
				name: "collision",
				version: "1.0.0",
				reporters: [{
					name: "json",
					render: () => "ignored",
				}],
			};`,
		);

		const { registry, errors } = await loadPlugins(
			[path],
			null,
			BUILTIN_COMMANDS,
		);

		expect(errors.length).toBeGreaterThan(0);
		expect(errors[0]).toContain("conflicts with a built-in reporter");
		expect(registry.reporters.has("json")).toBe(false);
		expect(registry.plugins.has("collision")).toBe(true);
	});

	test("rejects duplicate plugin names", async () => {
		const path1 = writePlugin(
			"dup1.ts",
			`export default { name: "dup", version: "1.0.0" };`,
		);
		const path2 = writePlugin(
			"dup2.ts",
			`export default { name: "dup", version: "2.0.0" };`,
		);

		const { errors } = await loadPlugins(
			[path1, path2],
			null,
			BUILTIN_COMMANDS,
		);

		expect(errors.length).toBeGreaterThan(0);
		expect(errors[0]).toContain("same name is already loaded");
	});

	test("rejects plugin commands that collide with other plugins", async () => {
		const path1 = writePlugin(
			"first.ts",
			`export default {
				name: "first",
				version: "1.0.0",
				commands: [{
					name: "shared-cmd",
					summary: "First",
					scope: "page",
					usage: "boathook --session NAME plugin first shared-cmd",
					handler: async () => ({ ok: true, data: "first" }),
				}],
			};`,
		);
		const path2 = writePlugin(
			"second.ts",
			`export default {
				name: "second",
				version: "1.0.0",
				commands: [{
					name: "shared-cmd",
					summary: "Second",
					scope: "page",
					usage: "boathook --session NAME plugin second shared-cmd",
					handler: async () => ({ ok: true, data: "second" }),
				}],
			};`,
		);

		const { registry, errors } = await loadPlugins(
			[path1, path2],
			null,
			BUILTIN_COMMANDS,
		);

		expect(errors.length).toBeGreaterThan(0);
		expect(errors[0]).toContain("conflicts with plugin 'first'");
		// First plugin's command wins
		expect(registry.commands.get("shared-cmd")?.plugin).toBe("first");
	});

	test("registers lifecycle hooks", async () => {
		const path = writePlugin(
			"hooks-plugin.ts",
			`export default {
				name: "hooked",
				version: "1.0.0",
				hooks: {
					beforeCommand: async () => {},
					afterCommand: async () => {},
					cleanup: async () => {},
				},
			};`,
		);

		const { registry, errors } = await loadPlugins(
			[path],
			null,
			BUILTIN_COMMANDS,
		);

		expect(errors).toHaveLength(0);
		expect(registry.hooks.beforeCommand).toHaveLength(1);
		expect(registry.hooks.afterCommand).toHaveLength(1);
		expect(registry.hooks.cleanup).toHaveLength(1);
	});

	test("continues loading when init hook throws", async () => {
		const path = writePlugin(
			"bad-init.ts",
			`export default {
				name: "bad-init",
				version: "1.0.0",
				hooks: {
					init: async () => { throw new Error("init boom"); },
				},
			};`,
		);

		const { registry, errors } = await loadPlugins(
			[path],
			null,
			BUILTIN_COMMANDS,
		);

		expect(errors.length).toBeGreaterThan(0);
		expect(errors[0]).toContain("init hook failed");
		// Plugin is still registered despite init failure
		expect(registry.plugins.has("bad-init")).toBe(true);
	});
});

// ── Hooks execution ─────────────────────────────────────────────────

describe("runBeforeHooks", () => {
	const dummyCtx = {
		page: {} as never,
		context: {} as never,
		config: null,
		args: [],
		options: undefined,
		capabilities: {},
		sessionState: {},
		request: {},
	};

	test("returns undefined when no hooks are registered", async () => {
		const registry = createEmptyRegistry();
		const result = await runBeforeHooks(registry, "goto", () => dummyCtx);
		expect(result).toBeUndefined();
	});

	test("returns Response when a hook short-circuits", async () => {
		const registry = createEmptyRegistry();
		registry.hooks.beforeCommand.push({
			plugin: "blocker",
			hook: async ({ command, page }) => {
				expect(command).toBe("goto");
				expect(page).toBe(dummyCtx.page);
				return { ok: false, error: "blocked" };
			},
		});

		const result = await runBeforeHooks(registry, "goto", () => dummyCtx);
		expect(result).toEqual({ ok: false, error: "blocked" });
	});

	test("returns error response when a hook throws", async () => {
		const registry = createEmptyRegistry();
		registry.hooks.beforeCommand.push({
			plugin: "thrower",
			hook: async () => {
				throw new Error("hook boom");
			},
		});

		const result = await runBeforeHooks(registry, "goto", () => dummyCtx);
		expect(result?.ok).toBe(false);
		expect((result as any).error).toContain("hook boom");
	});

	test("runs hooks in order, stops at first short-circuit", async () => {
		const calls: string[] = [];
		const registry = createEmptyRegistry();
		registry.hooks.beforeCommand.push({
			plugin: "first",
			hook: async () => {
				calls.push("first");
			},
		});
		registry.hooks.beforeCommand.push({
			plugin: "blocker",
			hook: async () => {
				calls.push("blocker");
				return { ok: false, error: "stop" };
			},
		});
		registry.hooks.beforeCommand.push({
			plugin: "never",
			hook: async () => {
				calls.push("never");
			},
		});

		await runBeforeHooks(registry, "goto", () => dummyCtx);
		expect(calls).toEqual(["first", "blocker"]);
	});
});

describe("runAfterHooks", () => {
	const dummyCtx = {
		page: {} as never,
		context: {} as never,
		config: null,
		args: [],
		options: undefined,
		capabilities: {},
		sessionState: {},
		request: {},
	};

	test("runs all hooks even when one throws", async () => {
		const calls: string[] = [];
		const registry = createEmptyRegistry();
		registry.hooks.afterCommand.push({
			plugin: "thrower",
			hook: async () => {
				calls.push("thrower");
				throw new Error("boom");
			},
		});
		registry.hooks.afterCommand.push({
			plugin: "survivor",
			hook: async ({ command, page, response }) => {
				expect(command).toBe("goto");
				expect(page).toBe(dummyCtx.page);
				expect(response).toEqual({ ok: true, data: "test" });
				expect(Object.isFrozen(response)).toBe(true);
				calls.push("survivor");
			},
		});

		await runAfterHooks(registry, "goto", () => dummyCtx, {
			ok: true,
			data: "test",
		});
		expect(calls).toEqual(["thrower", "survivor"]);
	});
});

describe("runCleanupHooks", () => {
	test("runs all cleanup hooks even when one throws", async () => {
		const calls: string[] = [];
		const registry = createEmptyRegistry();
		registry.hooks.cleanup.push({
			plugin: "thrower",
			hook: async () => {
				calls.push("thrower");
				throw new Error("cleanup boom");
			},
		});
		registry.hooks.cleanup.push({
			plugin: "ok",
			hook: async () => {
				calls.push("ok");
			},
		});

		await runCleanupHooks(registry);
		expect(calls).toEqual(["thrower", "ok"]);
	});
});

// ── getPluginSessionState ───────────────────────────────────────────

describe("getPluginSessionState", () => {
	test("creates state on first access", () => {
		const map = new Map<string, Record<string, unknown>>();
		const state = getPluginSessionState(map, "my-plugin");
		expect(state).toEqual({});
		expect(map.has("my-plugin")).toBe(true);
	});

	test("returns same state on subsequent access", () => {
		const map = new Map<string, Record<string, unknown>>();
		const state1 = getPluginSessionState(map, "my-plugin");
		state1.counter = 42;
		const state2 = getPluginSessionState(map, "my-plugin");
		expect(state2.counter).toBe(42);
		expect(state1).toBe(state2);
	});

	test("isolates state per plugin name", () => {
		const map = new Map<string, Record<string, unknown>>();
		const stateA = getPluginSessionState(map, "plugin-a");
		const stateB = getPluginSessionState(map, "plugin-b");
		stateA.value = "a";
		stateB.value = "b";
		expect(stateA.value).toBe("a");
		expect(stateB.value).toBe("b");
	});
});

// ── parseRequest with plugin commands ───────────────────────────────

describe("parseRequest with extraCommands", () => {
	test("accepts a plugin command when passed as extraCommands", () => {
		const extra = new Set(["my-plugin-cmd"]);
		const result = parseRequest(
			'{"cmd":"my-plugin-cmd","args":["foo"]}',
			extra,
		);
		expect(result.cmd as string).toBe("my-plugin-cmd");
		expect(result.args).toEqual(["foo"]);
	});

	test("rejects unknown command when not in extraCommands", () => {
		expect(() => parseRequest('{"cmd":"nonexistent","args":[]}')).toThrow(
			"Unknown command: nonexistent",
		);
	});

	test("still accepts built-in commands without extraCommands", () => {
		const result = parseRequest(
			'{"cmd":"goto","args":["https://example.com"]}',
		);
		expect(result.cmd).toBe("goto");
	});
});
