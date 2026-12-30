import { afterAll, describe, expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdirSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { CommandError } from "@boathook/plugin-sdk";
import { ConsoleBuffer } from "../../packages/core/src/browser/cdp-console.ts";
import {
	handleAssertAi,
	resolveModel,
} from "../../packages/core/src/commands/assert-ai.ts";
import { handleSubscribe } from "../../packages/core/src/commands/subscribe.ts";
import { resolveConfig } from "../../packages/core/src/config/session.ts";
import type { ServerDeps } from "../../packages/core/src/daemon/execute.ts";
import {
	instanceCommand,
	type Response,
	shutdownCommand,
} from "../../packages/core/src/ipc/protocol.ts";
import { createSessionPlugins } from "../../packages/core/src/plugins/host.ts";
import { instanceSchema } from "../../packages/core/src/session/store.ts";
import type { TabSnapshot } from "../../packages/core/src/session/tab-state.ts";
import { startTestServer as startServer } from "../support/session-server.ts";
import {
	sendSocketRequest,
	socketTestDirectory,
} from "../support/socket-command.ts";

const TEST_DIR = socketTestDirectory();
let testIndex = 0;

function testPaths() {
	testIndex++;
	const dir = join(TEST_DIR, `run-${testIndex}`);
	mkdirSync(dir, { recursive: true });
	return {
		dir,
		socketPath: join(dir, "test.sock"),
		idleTimeoutMs: 60_000,
	};
}

function mockPage(overrides: Record<string, unknown> = {}) {
	return {
		goto: mock(() => Promise.resolve()),
		title: mock(() => Promise.resolve("Mock Title")),
		innerText: mock(() => Promise.resolve("Mock body text")),
		on: mock(() => {}),
		opener: mock(() => Promise.resolve(null)),
		mainFrame: mock(() => ({})),
		url: mock(() => "https://example.com"),
		...overrides,
	} as never;
}

function mockContext(overrides: Record<string, unknown> = {}) {
	return {
		storageState: mock(() => Promise.resolve({ cookies: [], origins: [] })),
		addCookies: mock(() => Promise.resolve()),
		newPage: mock(() => Promise.resolve(mockPage())),
		clearCookies: mock(() => Promise.resolve()),
		...overrides,
	} as never;
}

function mockDeps(
	page: ReturnType<typeof mockPage>,
	overrides: Partial<ServerDeps> = {},
): ServerDeps {
	return {
		sessionName: "qa",
		page,
		context: mockContext(),
		config: null,
		...overrides,
	};
}

function sendCommand(
	socketPath: string,
	cmd: string,
	args: string[] = [],
	timeout?: number,
): Promise<Response> {
	const payload: Record<string, unknown> = { cmd, args };
	if (timeout) payload.timeout = timeout;
	return sendSocketRequest<Response>(socketPath, payload);
}

async function waitForInstance(
	socketPath: string,
	ready: (state: ReturnType<typeof instanceSchema.parse>) => boolean,
) {
	const deadline = performance.now() + 1000;
	while (true) {
		const response = await sendCommand(socketPath, instanceCommand);
		if (!response.ok) throw Error(response.error);
		const state = instanceSchema.parse(response.data);
		if (ready(state)) return state;
		if (performance.now() >= deadline) throw Error(JSON.stringify(state));
		await Bun.sleep(5);
	}
}

// Each test owns a distinct socket and directory. Only remove their shared
// parent after every server has finished its own shutdown.
afterAll(() => rmSync(TEST_DIR, { recursive: true, force: true }));

describe.concurrent("integration: timeout", () => {
	test("page readers and inventory bypass a busy peer, but a queued switch orders later reads", async () => {
		const config = testPaths();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const left = mockPage({
			evaluate: async () => {
				entered.resolve();
				await release.promise;
				return 1;
			},
			bringToFront: async () => {},
		});
		const right = mockPage({ evaluate: async () => [] });
		const { shutdown } = await startServer(
			mockDeps(left, { context: mockContext({ pages: () => [left, right] }) }),
			config,
			async () => {},
		);
		const send = (cmd: string, args: string[] = [], tab?: string) =>
			sendSocketRequest<Response>(config.socketPath, {
				cmd,
				args,
				tab,
				timeout: 2000,
				json: true,
			});
		try {
			const tabs = await send("tab", ["list"]);
			if (!tabs.ok) throw Error(tabs.error);
			const [a, b] = (tabs.data as { tabId: string }[]).map((t) => t.tabId);
			const busy = send("eval", ["'private-expression'"], a);
			await entered.promise;
			const results = await Promise.all([
				send("video", ["status"]),
				send("screenshot", ["count"]),
				send("screenshot", ["list"]),
				send("title", [], b),
			]);
			expect(results.map((r) => r.ok || r.code)).toEqual(
				results.map(() => true),
			);
			const barrier = send("tab", ["switch"], a);
			await waitForInstance(
				config.socketPath,
				(state) => !!state.queued?.barrier,
			);
			const follower = send("title", [], b);
			try {
				const receipt = await waitForInstance(
					config.socketPath,
					(state) => state.queued?.count === 2,
				);
				expect(receipt).toMatchObject({
					running: [{ command: "eval", tabId: a }],
					queued: {
						count: 2,
						barrier: { command: "tab switch", waitingFor: [a] },
					},
				});
				expect(JSON.stringify(await send(instanceCommand))).not.toContain(
					"private-expression",
				);
			} finally {
				release.resolve();
				await busy;
			}
			expect(await barrier).toMatchObject({ ok: true });
			expect(await follower).toMatchObject({ ok: true });
			expect(await send(instanceCommand)).toMatchObject({
				data: { running: [], queued: { count: 0 } },
			});
		} finally {
			release.resolve();
			await shutdown();
		}
	});

	test.each([
		"apply",
		"persist",
		"rollback",
		"disconnect",
	] as const)("stalled plugin %s refuses queued and new work until the transaction settles", async (scenario) => {
		const stage = scenario === "disconnect" ? "apply" : scenario;
		const config = testPaths();
		const entry = join(config.dir, "transaction.ts");
		await Bun.write(
			entry,
			`import {definePlugin} from ${JSON.stringify(import.meta.resolve("@boathook/plugin-sdk"))};
import {z} from ${JSON.stringify(import.meta.resolve("zod"))};
export const entered = Promise.withResolvers();
export const release = Promise.withResolvers();
export function pause() {
  entered.resolve();
  return release.promise;
}
export default definePlugin({
  name: "txn", version: "1.0.0", optionsSchema: z.object({ value: z.string() }),
  create({ command }) {
    return {
      async applyOptions({ onRollback }) {
        const stage = ${JSON.stringify(stage)};
        if (stage === "apply") await pause();
        if (stage === "rollback") {
          onRollback(pause);
          throw Error("apply failed");
        }
      },
      commands: [command.session({
        name: "set", summary: "Set",
        run({ config }) {
          return config.change(() => ({ options: { value: "changed" }, data: "ok" }));
        },
      })],
    };
  },
});`,
		);
		const { entered, release, pause } = await import(entry);
		const settings = await resolveConfig(
			{
				plugins: [
					{ id: "txn", entry, enabled: true, options: { value: "old" } },
				],
			},
			config.dir,
		);
		const persist = mock(async () => {
			if (stage === "persist") await pause();
		});
		const plugins = await createSessionPlugins(settings, persist);
		const title = mock(async () => "peer");
		const { shutdown } = await startServer(
			mockDeps(mockPage({ title })),
			config,
			async () => {},
			{ plugins },
		);
		const read = () =>
			sendSocketRequest(config.socketPath, {
				cmd: "title",
				timeout: 2000,
			});
		const client =
			scenario === "disconnect" ? connect(config.socketPath) : undefined;
		try {
			const writer = client
				? undefined
				: sendCommand(config.socketPath, "txn:set", [], 500);
			client?.write(
				`${JSON.stringify({ command: "plugin txn set", timeout: 10000 })}\n`,
			);
			await entered.promise;
			title.mockClear();
			const queued = read();
			await waitForInstance(
				config.socketPath,
				(state) => state.queued?.count === 1,
			);
			if (client) client.destroy();
			else
				expect(await writer).toMatchObject({ code: "COMMAND_OUTCOME_UNKNOWN" });
			expect(await queued).toMatchObject({ code: "CONFIG_UPDATE_PENDING" });
			expect(await read()).toMatchObject({ code: "CONFIG_UPDATE_PENDING" });
			expect(title).not.toHaveBeenCalled();
			expect(
				await sendCommand(config.socketPath, instanceCommand),
			).toMatchObject({
				data: {
					configurationUpdate: { plugin: "txn", stage, stalled: true },
					queued: { count: 0 },
				},
			});
			expect(
				await sendCommand(config.socketPath, "tab", ["list"]),
			).toMatchObject({ ok: true });
			release.resolve();
			await waitForInstance(
				config.socketPath,
				(state) => !state.configurationUpdate && !state.running?.length,
			);
			expect(await read()).toMatchObject({ ok: true });
			expect(title).toHaveBeenCalledTimes(1);
			expect(persist).toHaveBeenCalledTimes(stage === "persist" ? 1 : 0);
			expect(
				await sendCommand(config.socketPath, instanceCommand),
			).not.toHaveProperty("data.configurationUpdate");
		} finally {
			client?.destroy();
			release.resolve();
			await shutdown();
			await plugins.cleanup();
		}
	});

	test("disconnect removes subscriptions without waiting for idle", async () => {
		const events = new EventEmitter();
		const page = mockPage({
			on: events.on.bind(events),
			once: events.once.bind(events),
			off: events.off.bind(events),
		});
		const controller = new AbortController();
		const subscription = handleSubscribe(
			page,
			new ConsoleBuffer(10),
			{ idleTimeout: 30 },
			{ signal: controller.signal },
		);
		expect(events.listenerCount("response")).toBe(1);
		controller.abort();
		await expect(subscription).rejects.toBe(controller.signal.reason);
		expect(events.eventNames()).toHaveLength(0);
	});

	test("cancellation interrupts a pending assertion request", async () => {
		const entered = Promise.withResolvers<void>();
		const response = Promise.withResolvers<globalThis.Response>();
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch() {
				entered.resolve();
				return response.promise;
			},
		});
		const controller = new AbortController();
		const key = `BOATHOOK_TEST_${crypto.randomUUID()}`;
		process.env[key] = "test";
		try {
			const request = handleAssertAi(
				mockPage(),
				"ready",
				{ ...resolveModel({ baseUrl: server.url.href }), key },
				async () => Buffer.from("test"),
				{ signal: controller.signal },
			);
			await entered.promise;
			controller.abort();
			expect(await request).toMatchObject({ ok: false });
		} finally {
			delete process.env[key];
			response.resolve(new globalThis.Response());
			server.stop(true);
		}
	});

	test.each([
		"failure",
		"path",
	])("a lost download %s reply cannot block a queued session command and another tab", async (phase) => {
		const config = testPaths();
		const events = new EventEmitter();
		const page = mockPage({
			on: events.on.bind(events),
			off: events.off.bind(events),
		});
		const peer = mockPage();
		const context = mockContext({ pages: () => [page, peer] });
		const started = Promise.withResolvers<void>();
		const transfer = Promise.withResolvers<void>();
		const source = join(config.dir, "source.txt");
		const destination = join(config.dir, "saved.txt");
		await Bun.write(source, "late");
		await Bun.write(destination, "original");
		const stall = () => {
			started.resolve();
			return transfer.promise;
		};
		const path = mock(async () => {
			if (phase === "path") await stall();
			return source;
		});
		const cancel = mock(() => transfer.promise);
		const { shutdown } = await startServer(
			mockDeps(page, { context }),
			config,
			async () => {},
		);
		try {
			const list = await sendSocketRequest<Response>(config.socketPath, {
				cmd: "tab",
				args: ["list"],
				json: true,
			});
			if (!list.ok) throw Error(list.error);
			const [left, right] = list.data as Array<{ tabId: string }>;
			events.emit("download", {
				url: () => "https://example.com/file",
				suggestedFilename: () => "source.txt",
				async failure() {
					if (phase === "failure") await stall();
					return null;
				},
				cancel,
				path,
			});
			const download = sendSocketRequest<Response>(config.socketPath, {
				cmd: "wait",
				args: ["--download", destination],
				tab: left?.tabId,
				timeout: 500,
			});
			await started.promise;
			const rename = sendSocketRequest<Response>(config.socketPath, {
				cmd: "tab",
				args: ["rename", "other"],
				tab: right?.tabId,
				timeout: 2000,
			});
			const read = sendSocketRequest<Response>(config.socketPath, {
				cmd: "title",
				tab: right?.tabId,
				timeout: 2000,
			});
			const results = await Promise.all([download, rename, read]);
			expect(results.slice(1)).toMatchObject([
				{ ok: true },
				{ ok: true, data: "Mock Title" },
			]);
			expect(results[0]).toMatchObject({ code: "WAIT_TIMEOUT" });
			expect(cancel).toHaveBeenCalledTimes(1);
		} finally {
			transfer.resolve();
			await shutdown();
		}
		expect(path).toHaveBeenCalledTimes(phase === "path" ? 1 : 0);
		expect(await Bun.file(destination).text()).toBe("original");
	});
	test.each([
		"open",
		"close",
	])("a lost scratch page %s reply cannot hold the session", async (phase) => {
		const config = testPaths();
		const entered = Promise.withResolvers<void>();
		const reply = Promise.withResolvers<void>();
		const closed = Promise.withResolvers<void>();
		const navigate = mock(async () => undefined);
		const stall = () => {
			entered.resolve();
			return reply.promise;
		};
		const close = mock(async () => {
			if (phase === "close") await stall();
			closed.resolve();
		});
		const context = mockContext({
			async newPage() {
				if (phase === "open") await stall();
				return mockPage({ goto: navigate, close });
			},
		});
		const { shutdown } = await startServer(
			mockDeps(mockPage(), { context }),
			config,
			async () => {},
		);
		try {
			const command = sendCommand(
				config.socketPath,
				"crawl",
				["https://example.com"],
				150,
			);
			await entered.promise;
			expect(await command).toMatchObject({ code: "COMMAND_OUTCOME_UNKNOWN" });
			expect(
				await sendSocketRequest<Response>(config.socketPath, {
					cmd: "title",
					timeout: 2200,
				}),
			).toMatchObject({ ok: true, data: "Mock Title" });
		} finally {
			reply.resolve();
			await closed.promise;
			await shutdown();
		}
		expect(close).toHaveBeenCalledTimes(1);
		expect(navigate).toHaveBeenCalledTimes(phase === "open" ? 0 : 1);
	});

	test("a stalled CDP detach releases an exclusive reload without repeating it", async () => {
		const config = testPaths();
		const detach = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		const reload = mock(async () => {});
		const page = mockPage({ reload });
		const context = mockContext({
			async newCDPSession() {
				return Object.assign(new EventEmitter(), {
					async send() {
						return {};
					},
					async detach() {
						entered.resolve();
						await detach.promise;
					},
				});
			},
		});
		const { shutdown } = await startServer(
			mockDeps(page, { context }),
			config,
			async () => {},
		);
		try {
			const command = sendCommand(config.socketPath, "reload", ["--hard"], 150);
			await entered.promise;
			expect(await command).toMatchObject({ code: "COMMAND_OUTCOME_UNKNOWN" });
			expect(
				await sendSocketRequest<Response>(config.socketPath, {
					cmd: "title",
					timeout: 2200,
				}),
			).toMatchObject({ ok: true });
		} finally {
			detach.resolve();
			await shutdown();
		}
		expect(reload).not.toHaveBeenCalled();
	});
	test("rejects a subscription that cannot fit the deadline without blocking the session", async () => {
		const config = testPaths();
		const { shutdown } = await startServer(
			mockDeps(mockPage({ off: mock(() => {}) })),
			config,
			async () => {},
		);

		try {
			expect(
				await sendCommand(
					config.socketPath,
					"subscribe",
					["--idle-timeout", "1"],
					50,
				),
			).toMatchObject({ ok: false, code: "INVALID_ARGUMENTS", exitCode: 2 });
			expect(await sendCommand(config.socketPath, "title")).toMatchObject({
				ok: true,
				data: "Mock Title",
			});
		} finally {
			await shutdown();
		}
	});

	test("does not dispatch a plugin command after its tab preparation times out", async () => {
		const config = testPaths();
		const page = mockPage();
		const contextEvents = new EventEmitter();
		const context = mockContext({ on: contextEvents.on.bind(contextEvents) });
		const target = mockPage({
			once: mock(() => {}),
			off: mock(() => {}),
			isClosed: () => false,
			context: () => context,
			close: async () => {},
			opener: async () => page,
			url: () => "https://example.com/preparing",
		});
		const ready = Promise.withResolvers<void>();
		const command = "probe:deadline";
		const entry = join(config.dir, "probe.ts");
		await Bun.write(
			entry,
			`
			import { definePlugin } from ${JSON.stringify(import.meta.resolve("@boathook/plugin-sdk"))};
			export const probe = { prepare: async (_page) => {}, runs: 0 };
			export default definePlugin({
				name: "probe", version: "1.0.0",
				create({ command }) {
					return {
						preparePage({ rawPage }) { return probe.prepare(rawPage); },
						commands: [command.page({
							name: "deadline", summary: "Read the remaining budget",
							run({ execution }) {
								probe.runs++;
								return execution.remainingMs();
							},
						})],
					};
				},
			});
		`,
		);
		const { probe } = await import(entry);
		probe.prepare = (tab: { url(): string }) =>
			tab.url().endsWith("/preparing") ? ready.promise : Promise.resolve();
		const settings = await resolveConfig(
			{ plugins: [{ id: "probe", entry, enabled: true }] },
			config.dir,
		);
		const plugins = await createSessionPlugins(settings, async () => {});
		const { shutdown } = await startServer(
			mockDeps(page, { context }),
			config,
			async () => {},
			{ plugins },
		);

		try {
			contextEvents.emit("page", target);
			const listed = await sendSocketRequest<Response>(config.socketPath, {
				cmd: "tab",
				args: ["list"],
				json: true,
			});
			if (!listed.ok) throw new Error(listed.error);
			const tabs = listed.data as Array<{ tabId: string }>;
			expect(tabs).toHaveLength(2);
			const response = await sendSocketRequest<Response>(config.socketPath, {
				cmd: command,
				args: [],
				tab: tabs[1]?.tabId,
				timeout: 50,
			});
			expect(response).toMatchObject({
				ok: false,
				code: "COMMAND_OUTCOME_UNKNOWN",
			});
			// The tab owns preparation. A timed-out waiter must release its
			// reservation without cancelling initialization for the next user.
			const instance = await sendSocketRequest<Response>(config.socketPath, {
				cmd: instanceCommand,
				args: [],
			});
			expect(instance.ok).toBe(true);
			expect(instance).not.toHaveProperty("data.activeCommand");
			ready.resolve();
			expect(
				await sendSocketRequest(config.socketPath, {
					cmd: "title",
					args: [],
					tab: tabs[1]?.tabId,
				}),
			).toMatchObject({
				ok: true,
			});
			expect(probe.runs).toBe(0);
		} finally {
			ready.resolve();
			await shutdown();
		}
	});

	test("navigation timeout releases the tab while Chrome still owes the reply", async () => {
		const config = testPaths();
		const navigation = Promise.withResolvers<void>();
		const page = mockPage({ goto: mock(() => navigation.promise) });
		const { shutdown } = await startServer(
			mockDeps(page),
			config,
			async () => {},
		);

		try {
			const response = await sendCommand(
				config.socketPath,
				"goto",
				["https://slow.example.com"],
				100, // 100ms timeout
			);
			expect(response.ok).toBe(false);
			if (!response.ok) {
				expect(response.code).toBe("COMMAND_OUTCOME_UNKNOWN");
				expect(response.error).toContain("100 ms");
			}
			// A second command must finish before the navigation reply arrives.
			expect(
				await sendCommand(config.socketPath, "title", [], 500),
			).toMatchObject({ ok: true, data: "Mock Title" });
			const instance = await sendSocketRequest<Response>(config.socketPath, {
				cmd: instanceCommand,
				args: [],
			});
			expect(instance.ok).toBe(true);
			expect(instance).not.toHaveProperty("data.activeCommand");
		} finally {
			navigation.resolve();
			await shutdown();
		}
	});

	test("a socket command cannot wait past its queue budget or execute after expiry", async () => {
		const config = testPaths();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const title = mock(async () => "ready");
		const page = mockPage({
			title,
			evaluate: async () => {
				entered.resolve();
				await release.promise;
				return 1;
			},
		});
		const { shutdown } = await startServer(
			mockDeps(page, { config: { environments: {}, timeout: 110 } }),
			config,
			async () => {},
		);
		const busy = sendCommand(config.socketPath, "eval", ["1"], 2000);
		try {
			await entered.promise;
			const blocked = await Promise.all([
				sendCommand(config.socketPath, "title"),
				sendCommand(config.socketPath, "title", [], 70),
				sendSocketRequest<Response>(config.socketPath, {
					cmd: "click",
					args: ["#save"],
					json: true,
					observe: true,
					timeout: 70,
				}),
			]);
			expect(blocked[2]).toMatchObject({
				exitCode: 3,
				report: {
					kind: "action",
					data: {
						action: { status: "not-started" },
						observation: { status: "skipped" },
					},
				},
			});
			for (const result of blocked)
				expect(result).toMatchObject({ code: "COMMAND_NOT_STARTED" });
			expect(title).not.toHaveBeenCalled();
			release.resolve();
			expect((await busy).ok).toBe(true);
			expect(await sendCommand(config.socketPath, "title")).toMatchObject({
				data: "ready",
			});
			expect(title).toHaveBeenCalledTimes(1);
		} finally {
			release.resolve();
			await shutdown();
		}
	});

	test("commands without an execution default use the session timeout", async () => {
		const config = testPaths();
		const title = Promise.withResolvers<string>();
		const page = mockPage({ title: mock(() => title.promise) });
		const { shutdown } = await startServer(
			mockDeps(page, { config: { environments: {}, timeout: 150 } }),
			config,
			async () => {},
		);
		try {
			const response = await sendCommand(config.socketPath, "title", []);
			expect(response.ok).toBe(false);
			if (!response.ok) {
				expect(response.code).toBe("COMMAND_OUTCOME_UNKNOWN");
				expect(response.error).toContain("150 ms");
			}
		} finally {
			title.resolve("late");
			await shutdown();
		}
	});

	test("the shutdown request is exempt from command timeouts", async () => {
		const config = testPaths();
		const page = mockPage();
		const { shutdown } = await startServer(
			mockDeps(page, { config: { environments: {}, timeout: 1 } }),
			config,
			async () => {},
			{ checkpoint: () => {} },
		);

		try {
			const response = await sendCommand(config.socketPath, shutdownCommand);
			expect(response).toEqual({
				ok: true,
				format: "json",
				data: { checkpoint: "saved" },
			});
		} finally {
			// Wait for the shutdown request to finish cleaning up.
			try {
				await shutdown();
			} catch {}
		}
	});

	test("a failed tab checkpoint leaves the daemon available for a stop retry", async () => {
		const config = testPaths();
		let failure: Error | undefined = new CommandError(
			"STORAGE_BUSY",
			"busy",
			3,
		);
		let saved: TabSnapshot | undefined;
		const { shutdown } = await startServer(
			mockDeps(mockPage()),
			config,
			async () => {},
			{
				checkpoint(tabs) {
					if (failure) throw failure;
					saved = tabs;
				},
			},
		);

		try {
			expect(
				await sendCommand(config.socketPath, shutdownCommand),
			).toMatchObject({
				ok: false,
				code: "STORAGE_BUSY",
				exitCode: 3,
			});
			failure = new Error("disk full");
			expect(
				await sendCommand(config.socketPath, shutdownCommand),
			).toMatchObject({
				ok: false,
				code: "STOP_FAILED",
			});
			expect(await sendCommand(config.socketPath, "title")).toEqual({
				ok: true,
				data: "Mock Title",
			});

			expect(saved).toBeUndefined();
			failure = undefined;
			expect(await sendCommand(config.socketPath, shutdownCommand)).toEqual({
				ok: true,
				format: "json",
				data: { checkpoint: "saved" },
			});
			expect(saved).toMatchObject({
				tabs: [{ url: "https://example.com" }],
			});
		} finally {
			await shutdown();
		}
	});
});
