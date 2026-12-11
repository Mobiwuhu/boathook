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
import { resolveConfig } from "../packages/core/src/config/session.ts";
import {
	createSessionPlugins,
	type SessionPluginHost,
} from "../packages/core/src/plugins/host.ts";
import { validatePlugin } from "../packages/core/src/plugins/modules.ts";

async function invokeSessionPlugin(
	host: SessionPluginHost,
	context: BrowserContext,
	name: string,
	args: string[] = [],
) {
	const command = host.command(name);
	if (command?.scope !== "session" || command.target !== undefined)
		throw new Error(`Missing test command ${name}`);
	return command.run({
		sessionContext: context,
		request: { cmd: name, args },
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
							async handler({ options }) {
								return { ok: true, format: "json", data: { value, options } };
							},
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
			expect(config.plugins[0]?.options).toEqual({ value: "007" });
			expect(await invoke("fixture:read")).toEqual({
				ok: true,
				format: "json",
				data: {
					value: outcome === "undone" ? 7 : 705,
					options: { value: outcome === "saved" ? 705 : 7 },
				},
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
			command: { scope: "page", target: "page", handler: async () => ({}) },
			message: "only with a session handler",
		},
		{
			command: {
				scope: "session",
				target: "page",
				configure: async () => ({}),
			},
			message: "only with a session handler",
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

describe("session plugin host", () => {
	let root: string;
	const context = {} as BrowserContext;
	const page = {
		context: () => context,
		title: async () => "Selected",
	} as Page;
	const invocation = {
		sessionContext: context,
		page,
		request: { cmd: "goto", args: [] },
	};

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "boathook-plugin-test-"));
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	function writePlugin(id: string, definition: string, exports = "") {
		const entry = join(root, `${id}.ts`);
		writeFileSync(
			entry,
			`${exports}
			export default {
				name: ${JSON.stringify(id)}, version: "1.0.0", apiVersion: ${PLUGIN_API_VERSION},
				${definition}
			};`,
		);
		return { id, entry };
	}

	async function createHost(...plugins: ReturnType<typeof writePlugin>[]) {
		const config = await resolveConfig({ plugins }, root);
		return createSessionPlugins(config, {}, async () => {});
	}

	test("binds page handlers and hooks to the selected tab and snapshots their input", async () => {
		const definition = `
			optionsSchema: z.object({ label: z.object({ text: z.string() }).default({ text: "saved" }) }),
			hooks: {
				async init({ sessionState, url }) { sessionState.url = url; },
				async prepareContext({ sessionState, capabilities }) {
					sessionState.rules = Boolean(capabilities.networkRules);
				},
				async preparePage({ sessionState, page }) { sessionState.ready = Boolean(page.context()); },
				async beforeCommand(context) {
					calls.push(context);
					context.options.label.text = "changed";
					context.args.push("extra");
				},
				async afterCommand(context) { calls.push(context); },
			},
			commands: [
				{ name: "record", scope: "page", summary: "Record command input",
					async handler(context) {
						calls.push(context);
						const { page, options, args } = context;
						return { ok: true, data: [await page.title(), options.label.text, ...args].join(" " ) };
					},
				},
				{ name: "read", scope: "session", summary: "Read state",
					async handler({ sessionState }) { return { ok: true, format: "json", data: sessionState }; },
				},
				{ name: "selected", scope: "session", target: "page", summary: "Read privileged state",
					async handler({ page, context, options }) {
						return { ok: true, data: (page.context() === context ? await page.title() : "") + " " + options.label.text };
					},
				},
			],`;
		const exports = `import { z } from ${JSON.stringify(import.meta.resolve("incur"))};
			export const calls = [];`;
		const first = writePlugin("first", definition, exports);
		const second = writePlugin("second", definition, exports);
		const host = await createHost(first, second);
		await host.initialize("https://example.com/");
		const forPlugin = mock(() => ({ replace: async () => {} }));
		await host.prepareContext(context, { networkRules: { forPlugin } });
		await host.preparePage(page);
		const command = host.command("first:record");
		if (command?.scope !== "page") throw new Error("Missing page command");
		const call = {
			...invocation,
			executionDeadline: performance.now() + 1_000,
			signal: new AbortController().signal,
			request: { cmd: "first:record", args: ["one"] },
		};
		await host.beforeCommand(call);
		const response = await command.run(call);
		await host.afterCommand(call, response);
		expect(response).toEqual({ ok: true, data: "Selected saved one" });
		const { calls } = await import(first.entry);
		expect(calls).toHaveLength(3);
		const facade = calls[0].page;
		expect(facade).not.toBe(page);
		expect("context" in facade).toBe(false);
		for (const invocation of calls) {
			expect(invocation.page).toBe(facade);
			expect(invocation.executionDeadline).toBe(call.executionDeadline);
			expect(invocation.signal).toBe(call.signal);
			for (const field of ["context", "config", "sessionState", "capabilities"])
				expect(field in invocation).toBe(false);
		}
		const targeted = host.command("first:selected");
		if (targeted?.target !== "page")
			throw new Error("Missing session page command");
		expect(await targeted.run(call)).toEqual({
			ok: true,
			data: "Selected saved",
		});
		expect(host.manifest("first")?.commands).toContainEqual(
			expect.objectContaining({
				path: ["selected"],
				scope: "session",
				target: "page",
			}),
		);
		expect(forPlugin.mock.calls).toEqual([["first"], ["second"]]);
		const state = {
			url: "https://example.com/",
			rules: true,
			ready: true,
		};
		expect(
			await invokeSessionPlugin(host, context, "first:read"),
		).toMatchObject({
			data: state,
		});
		const secondState = await invokeSessionPlugin(host, context, "second:read");
		expect(secondState.ok && secondState.data).toEqual(state);
		const nextHost = await createHost(first);
		const nextState = await invokeSessionPlugin(
			nextHost,
			context,
			"first:read",
		);
		expect(nextState.ok && nextState.data).toEqual({});
	});

	test("rejects repeated commands after normalizing their path", async () => {
		const plugin = writePlugin(
			"duplicate",
			`commands: [
			{ name: "test run", scope: "session", summary: "Run", handler: async () => ({ ok: true, data: "first" }) },
			{ name: "test   run", scope: "session", summary: "Run", handler: async () => ({ ok: true, data: "second" }) },
		],`,
		);
		await expect(createHost(plugin)).rejects.toMatchObject({
			code: "INVALID_PLUGIN",
		});
	});

	test("registers custom reporters and rejects duplicate or reserved names", async () => {
		const definition = `reporters: [{ name: "teamcity", render: ({ flowName }) => ".tc " + flowName }],`;
		const plugin = writePlugin("reporters", definition);
		const host = await createHost(plugin);
		const reporter = host.customReporters.get("teamcity");
		expect(
			reporter?.render({ flowName: "example", results: [], durationMs: 0 }),
		).toBe(".tc example");
		await expect(
			createHost(plugin, writePlugin("duplicate", definition)),
		).rejects.toMatchObject({
			code: "INVALID_PLUGIN",
		});
		await expect(
			createHost(
				writePlugin(
					"reserved",
					`reporters: [{ name: "json", render: () => "" }],`,
				),
			),
		).rejects.toMatchObject({
			code: "INVALID_PLUGIN",
		});
	});

	test.each([
		false,
		true,
	])("stops before dispatch when a command hook blocks or fails (throws=%s)", async (throws) => {
		const blocker = writePlugin(
			"blocker",
			`hooks: { async beforeCommand({ command, page }) {
			if (command !== "goto" || !page) throw Error("wrong command context");
			${throws ? 'throw Error("hook boom");' : 'return { ok: false, error: "blocked" };'}
		} },`,
		);
		const observer = writePlugin(
			"observer",
			`hooks: { async beforeCommand() { calls.push("unexpected"); } },`,
			"export const calls: string[] = [];",
		);
		const host = await createHost(blocker, observer);
		expect(await host.beforeCommand(invocation)).toEqual({
			ok: false,
			error: throws
				? "Plugin 'blocker' beforeCommand hook failed: hook boom"
				: "blocked",
		});
		expect((await import(observer.entry)).calls).toEqual([]);
	});

	test("reports init failures and still runs later init, observer, and cleanup hooks", async () => {
		const failure = writePlugin(
			"failure",
			`hooks: {
			async init() { throw Error("init boom"); },
			async afterCommand() { throw Error("observer boom"); },
			async cleanup() { throw Error("cleanup boom"); },
		},`,
		);
		const observer = writePlugin(
			"observer",
			`hooks: {
			async init() { calls.push("init"); },
			async afterCommand({ command, response }) { calls.push([command, response, Object.isFrozen(response)]); },
			async cleanup() { calls.push("cleanup"); },
		},`,
			"export const calls: unknown[] = [];",
		);
		const host = await createHost(failure, observer);
		await expect(host.initialize()).rejects.toMatchObject({
			code: "PLUGIN_INIT_FAILED",
			message: "Plugin 'failure': init hook failed: init boom",
		});
		const response = { ok: true, data: "navigated" } as const;
		await host.afterCommand(invocation, response);
		await host.cleanup();
		expect((await import(observer.entry)).calls).toEqual([
			"init",
			["goto", response, true],
			"cleanup",
		]);
	});
});
