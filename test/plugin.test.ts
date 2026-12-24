import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type NetworkRules, PLUGIN_API_VERSION } from "@boathook/plugin-sdk";
import type { BrowserContext, Page } from "playwright";
import { BrowserOperations } from "../packages/core/src/browser/operations.ts";
import { resolveConfig } from "../packages/core/src/config/session.ts";
import {
	createSessionPlugins,
	type SessionPluginHost,
} from "../packages/core/src/plugins/host.ts";
import { loadProductPlugin } from "../packages/core/src/plugins/modules.ts";

let root: string;
const context = {} as BrowserContext;

function prepareHost(
	host: SessionPluginHost,
	operations = new BrowserOperations(context),
) {
	return host.prepareContext(context, undefined, undefined, operations);
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "boathook-plugin-test-"));
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

function fixture(definition: string, setup = "") {
	const entry = join(root, "fixture.ts");
	writeFileSync(
		entry,
		`
		import { definePlugin } from ${JSON.stringify(import.meta.resolve("@boathook/plugin-sdk"))};
		import { z } from ${JSON.stringify(import.meta.resolve("incur"))};
		${setup}
		export default definePlugin({ name: "fixture", version: "1.0.0", ${definition} });`,
	);
	return { id: "fixture", enabled: true, entry };
}

function testPage(title: string) {
	let closed = false;
	const events = new EventEmitter();
	const rawPage = Object.assign(events, {
		title: async () => title,
		isClosed: () => closed,
	}) as unknown as Page;
	return {
		rawPage,
		close() {
			closed = true;
			events.emit("close");
		},
	};
}

async function invokeSession(
	host: SessionPluginHost,
	cmd: string,
	args: string[] = [],
	signal?: AbortSignal,
) {
	const command = host.prepare(cmd, args);
	if (!command || command.scope === "page")
		throw new Error(`Missing test command ${cmd}`);
	return command.run({ request: { cmd, args }, signal });
}

const hostConfigPlugin = `
	optionsSchema: z.strictObject({ value: z.string().transform(Number) }),
	create({ command }) {
		let value;
		return {
			prepareContext({ options }) { value = options.value; },
			applyOptions({ previous, next, onRollback }) {
				onRollback(() => {
					if (rollbackFails) throw new Error("cannot restore");
					value = previous.value;
				});
				value = next.value;
			},
			commands: [
				command.session({ name: "append", summary: "Append digits", args: z.object({ digits: z.string() }),
					run({ config, input: { digits } }) {
						return config.change(saved => {
							const value = saved.value.concat(digits);
							return { options: { value }, data: value };
						});
					},
				}),
				command.session({ name: "read", summary: "Read", run({ config }) { return { value, options: config.current }; } }),
			],
		};
	}`;

test.each([
	"saved",
	"undone",
	"rollback-failed",
] as const)("keeps saved settings separate from runtime options when %s", async (outcome) => {
	const plugin = fixture(
		hostConfigPlugin,
		`const rollbackFails = ${outcome === "rollback-failed"};`,
	);
	const config = await resolveConfig(
		{ plugins: [{ ...plugin, options: { value: "007" } }] },
		root,
	);
	const host = await createSessionPlugins(config, async (next) => {
		expect(next.plugins[0]?.options).toEqual({ value: "00705" });
		if (outcome !== "saved") throw new Error("cannot write session");
	});
	await prepareHost(host);
	const update = await invokeSession(host, "fixture:append", ["05"]);
	if (outcome === "saved")
		expect(update).toMatchObject({ ok: true, data: "00705" });
	else if (outcome === "undone")
		expect(update).toMatchObject({
			ok: false,
			error: expect.stringContaining("cannot write session"),
		});
	else
		expect(update).toMatchObject({ ok: false, code: "CONFIG_ROLLBACK_FAILED" });
	expect(host.restartRequired).toBe(outcome === "rollback-failed");
	if (outcome === "rollback-failed") {
		expect(host.requireHealthyConfiguration).toThrow(/restart the session/i);
		expect(host.inspectConfiguration(plugin.id)).toMatchObject({
			ok: true,
			data: {
				restartRequired: true,
				rollbackFailed: [plugin.id],
				plugin: { options: { value: "007" } },
			},
		});
		expect(await invokeSession(host, "fixture:append", ["06"])).toMatchObject({
			ok: false,
			code: "RESTART_REQUIRED",
		});
	}
	expect(config.plugins[0]?.options).toEqual({ value: "007" });
	expect(await invokeSession(host, "fixture:read")).toMatchObject({
		ok: true,
		data: {
			value: outcome === "undone" ? 7 : 705,
			options: { value: outcome === "saved" ? 705 : 7 },
		},
	});
});

test.each([
	"inspect",
	"session",
] as const)("cancellation releases a pending %s plugin without applying late results", async (scope) => {
	const plugin = fixture(
		`optionsSchema: z.object({ value: z.string() }),
        create({ command }) {
            return { commands: [command.${scope}({ name: "delay", summary: "Wait for an external result",
                async run({ config }) {
                    started.resolve();
                    await proceed.promise;
                    if (!config.change) throw new Error("late inspection failure");
                    return config.change(() => ({ options: { value: "late" }, data: "late" }));
                }
            })] };
        }`,
		`export const started = Promise.withResolvers();
        export const proceed = Promise.withResolvers();`,
	);
	const config = await resolveConfig(
		{ plugins: [{ ...plugin, options: { value: "initial" } }] },
		root,
	);
	const { started, proceed } = await import(plugin.entry);
	const persist = mock(async () => {});
	const host = await createSessionPlugins(config, persist);
	await prepareHost(host);
	const controller = new AbortController();
	const pending = invokeSession(host, "fixture:delay", [], controller.signal);
	await started.promise;
	controller.abort();
	try {
		expect(await pending).toMatchObject({ ok: false });
	} finally {
		proceed.resolve();
		await Bun.sleep(0);
		await host.cleanup();
	}
	expect(persist).not.toHaveBeenCalled();
});

test("a configuration commit already in progress retains its reservation through persistence", async () => {
	const plugin = fixture(hostConfigPlugin, "const rollbackFails = false;");
	const config = await resolveConfig(
		{ plugins: [{ ...plugin, options: { value: "1" } }] },
		root,
	);
	const started = Promise.withResolvers<void>();
	const persisted = Promise.withResolvers<void>();
	const host = await createSessionPlugins(config, async () => {
		started.resolve();
		await persisted.promise;
	});
	await prepareHost(host);
	const controller = new AbortController();
	const done = mock(() => {});
	const update = invokeSession(
		host,
		"fixture:append",
		["2"],
		controller.signal,
	).finally(done);
	await started.promise;
	controller.abort();
	try {
		await Bun.sleep(0);
		expect(done).not.toHaveBeenCalled();
	} finally {
		persisted.resolve();
	}
	expect(await update).toMatchObject({ ok: true, data: "12" });
	expect(await invokeSession(host, "fixture:read")).toMatchObject({
		data: { value: 12, options: { value: 12 } },
	});
	await host.cleanup();
});

test.each([
	false,
	true,
])("configuration waits for page preparation until cancelled (%s)", async (cancel) => {
	const plugin = fixture(
		`optionsSchema: z.object({ value: z.string() }),
		create({ command }) {
			let active;
			return {
				prepareContext({ options }) { active = options.value; },
				async preparePage() {
					started.resolve();
					await proceed.promise;
					events.push(active);
				},
				applyOptions({ next }) { active = next.value; events.push("apply"); },
				commands: [command.session({ name: "update", summary: "Update config", run({ config }) {
					return config.change(() => ({ options: { value: "next" }, data: "next" }));
				} })],
			};
		}`,
		`export const events = [];
		 export const started = Promise.withResolvers();
		 export const proceed = Promise.withResolvers();`,
	);
	const config = await resolveConfig(
		{ plugins: [{ ...plugin, options: { value: "initial" } }] },
		root,
	);
	const { events, started, proceed } = await import(plugin.entry);
	const host = await createSessionPlugins(config, async () => {
		events.push("persist");
	});
	await prepareHost(host);
	const preparation = host.preparePage?.(testPage("active").rawPage);
	await started.promise;
	const controller = new AbortController();
	const update = invokeSession(host, "fixture:update", [], controller.signal);
	await Bun.sleep(0);
	expect(events).toEqual([]);
	if (cancel) {
		controller.abort();
		expect(await update).toMatchObject({ ok: false });
		expect(host.restartRequired).toBe(false);
	}
	proceed.resolve();
	await preparation;
	if (cancel) expect(events).toEqual(["initial"]);
	const committed = cancel ? invokeSession(host, "fixture:update") : update;
	expect(await committed).toMatchObject({ ok: true, data: "next" });
	expect(events).toEqual(["initial", "apply", "persist"]);
	await host.cleanup();
});

test("gives each plugin instance stable page handles and disposes a closed page", async () => {
	const plugin = fixture(`
		optionsSchema: z.object({ label: z.string().default("saved") }),
		create({ command }) {
			const pages = new Map();
			return {
				preparePage({ page, rawPage, onDispose }) {
					if (page === rawPage) throw new Error("Expected a stable page handle");
					pages.set(page, true);
					onDispose(() => pages.delete(page));
				},
				commands: [
					command.page({ name: "record", summary: "Record input", args: z.object({ label: z.string() }), flags: z.object({ verbose: z.boolean().default(false) }),
						async run(invocation) {
							const { page, input, execution } = invocation;
							return { title: await page.title(), input, aborted: execution.signal.aborted, remaining: execution.remainingMs() > 0, ready: pages.has(page), fields: Object.keys(invocation).sort() };
						},
					}),
					command.session({ name: "inspect", summary: "Show the instance state", run({ config }) { return { pages: pages.size, label: config.current.label }; } }),
				],
			};
		}`);
	const config = await resolveConfig({ plugins: [plugin] }, root);
	const host = await createSessionPlugins(config, async () => {});
	const separateHost = await createSessionPlugins(config, async () => {});
	const { rawPage, close } = testPage("Selected");
	const operations = new BrowserOperations(context);
	await prepareHost(host, operations);
	await host.preparePage?.(rawPage);
	const command = host.prepare("fixture:record", ["one", "--verbose"]);
	if (command?.scope !== "page") throw new Error("Missing page command");
	const call = {
		page: rawPage,
		executionDeadline: performance.now() + 1_000,
		request: { cmd: "fixture:record", args: ["one", "--verbose"] },
	};
	expect(
		await operations.run(rawPage, undefined, () => command.run(call)),
	).toMatchObject({
		ok: true,
		data: {
			title: "Selected",
			input: { label: "one", verbose: true },
			aborted: false,
			remaining: true,
			ready: true,
			fields: ["execution", "input", "page"],
		},
	});
	expect(await invokeSession(separateHost, "fixture:inspect")).toMatchObject({
		data: { pages: 0, label: "saved" },
	});
	expect(await invokeSession(host, "fixture:inspect")).toMatchObject({
		data: { pages: 1, label: "saved" },
	});
	close();
	await host.disposePage(rawPage);
	await host.cleanup();
	expect(await invokeSession(host, "fixture:inspect")).toMatchObject({
		data: { pages: 0 },
	});
});

test.each([
	false,
	true,
])("annotates prepare failures and releases resources in reverse order (closed=%s)", async (closes) => {
	const plugin = fixture(
		`create() {
			return {
				prepareContext({ onDispose }) { onDispose(() => { released.push("context"); }); },
				async preparePage({ onDispose }) {
					onDispose(() => { released.push("first"); });
					onDispose(() => { released.push("second"); });
					started.resolve();
					await proceed.promise;
					throw new Error("cannot observe page");
				},
			};
		}`,
		`export const released = [];
		 export const started = Promise.withResolvers();
		 export const proceed = Promise.withResolvers();`,
	);
	const config = await resolveConfig({ plugins: [plugin] }, root);
	const { released, started, proceed } = await import(plugin.entry);
	const host = await createSessionPlugins(config, async () => {});
	const { rawPage, close } = testPage("selected");
	await prepareHost(host);
	const ready = host.preparePage?.(rawPage, "t-selected");
	await started.promise;
	if (closes) close();
	proceed.resolve();
	await expect(ready).rejects.toMatchObject({
		code: closes ? "TAB_GONE" : "PLUGIN_PREPARE_FAILED",
		message: expect.stringMatching(
			/fixture.*preparePage.*t-selected.*cannot observe page/,
		),
	});
	expect(released).toEqual(["second", "first"]);
	await host.cleanup();
	expect(released).toEqual(["second", "first", "context"]);
});

test("reports a disposal failure after releasing the remaining plugin resources", async () => {
	const plugin = fixture(
		`create() {
			return {
				prepareContext({ onDispose }) { onDispose(() => { released.push("context"); }); },
				async preparePage({ page, onDispose }) {
					const title = await page.title();
					onDispose(() => {
						released.push(title);
						if (title === "broken") throw new Error("cannot release page");
					});
				},
			};
		}`,
		"export const released = [];",
	);
	const config = await resolveConfig({ plugins: [plugin] }, root);
	const { released } = await import(plugin.entry);
	const host = await createSessionPlugins(config, async () => {});
	await prepareHost(host);
	await host.preparePage?.(testPage("first").rawPage);
	await host.preparePage?.(testPage("broken").rawPage);
	await expect(host.cleanup()).rejects.toThrow(
		"Failed to release resources for plugin fixture",
	);
	expect(released).toEqual(["broken", "first", "context"]);
});

test.each([
	false,
	true,
])("reads and updates headers according to network rule availability (%s)", async (networkRules) => {
	const entry = join(import.meta.dir, "../packages/headers/src/index.ts");
	const config = await resolveConfig(
		{ plugins: [{ id: "headers", enabled: true, entry }] },
		root,
	);
	const persist = mock(async () => {});
	const host = await createSessionPlugins(config, persist);
	const replace = mock<NetworkRules["replace"]>(async () => {});
	await host.prepareContext(
		context,
		undefined,
		networkRules ? { forPlugin: () => ({ replace }) } : undefined,
		new BrowserOperations(context),
	);
	const list = await invokeSession(host, "headers:list");
	expect(list).toMatchObject({
		data: {
			scope: "all",
			names: [],
			version: 1,
			capabilities: { networkRules, networkObservation: true },
		},
	});
	const updated = await invokeSession(host, "headers:replace", [
		"--header",
		"x-qa-route=fixture",
	]);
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
		expect(await invokeSession(host, "headers:list")).toEqual(list);
	}
});

test("requires network rules to start with configured request headers", async () => {
	const entry = join(import.meta.dir, "../packages/headers/src/index.ts");
	const config = await resolveConfig(
		{
			plugins: [
				{
					id: "headers",
					enabled: true,
					entry,
					options: { set: { "x-qa-route": "fixture" } },
				},
			],
		},
		root,
	);
	const host = await createSessionPlugins(config, async () => {});
	await expect(prepareHost(host)).rejects.toMatchObject({
		code: "NETWORK_RULES_UNAVAILABLE",
	});
});

test.each([
	["null", "INVALID_PLUGIN"],
	[
		'{name:"wrong", version:"1.0.0", apiVersion:4, create:()=>({})}',
		"PLUGIN_API_UNSUPPORTED",
	],
	[
		`{name:"wrong", version:"1.0.0", apiVersion:${PLUGIN_API_VERSION}, create:async()=>({})}`,
		"INVALID_PLUGIN",
	],
	[
		`{name:"wrong", version:"1.0.0", apiVersion:${PLUGIN_API_VERSION}, create:()=>({preparePage:"bad"})}`,
		"INVALID_PLUGIN",
	],
])("rejects malformed plugin exports (%s)", async (value, code) => {
	const entry = join(root, "wrong.ts");
	writeFileSync(entry, `export default ${value};`);
	await expect(loadProductPlugin(entry)).rejects.toMatchObject({ code });
});

test("rejects repeated commands after normalizing their path", async () => {
	const plugin = fixture(`create({ command }) { return { commands: [
		command.session({ name: "test run", summary: "Run", run: () => "first" }),
		command.session({ name: "test   run", summary: "Run", run: () => "second" }),
	] }; }`);
	await expect(loadProductPlugin(plugin.entry)).rejects.toMatchObject({
		code: "INVALID_PLUGIN",
	});
});

test("inspection prepares once and exposes only an isolated configuration snapshot", async () => {
	const plugin = fixture(
		'optionsSchema:z.object({nested:z.object({count:z.number()})}),create({command}){let parsed=0;return {commands:[command.inspect({name:"read",summary:"read",args:z.object({label:z.string().transform(v=>{parsed++;return v})}),run({config,input,page}){const count=config.current.nested.count++;return {count,parsed,label:input.label,change:"change" in config,page:!!page}}})]}}',
	);
	const config = await resolveConfig(
		{ plugins: [{ ...plugin, options: { nested: { count: 1 } } }] },
		root,
	);
	const host = await createSessionPlugins(config, async () => {
		throw new Error("inspection cannot commit");
	});
	await prepareHost(host);
	expect(host.manifest("fixture")?.commands[0]?.scope).toBe("inspect");
	expect(() => host.prepare("fixture:read", [])).toThrow();
	expect(() => host.prepare("fixture:read", ["a", "b"])).toThrow();
	for (const parsed of [1, 2])
		expect(await invokeSession(host, "fixture:read", ["a"])).toMatchObject({
			ok: true,
			data: { count: 1, parsed, label: "a", change: false, page: false },
		});
	await host.cleanup();
});
