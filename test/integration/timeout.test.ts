import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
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

beforeEach(() => {
	mkdirSync(TEST_DIR, { recursive: true });
});

afterEach(() => {
	rmSync(TEST_DIR, { recursive: true, force: true });
});

describe("integration: timeout", () => {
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
			undefined,
			controller.signal,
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
				controller.signal,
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
				queueTimeout: 2000,
			});
			const read = sendSocketRequest<Response>(config.socketPath, {
				cmd: "title",
				tab: right?.tabId,
				queueTimeout: 2000,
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
					queueTimeout: 2200,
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
					queueTimeout: 2200,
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

	test("--timeout flag overrides default", async () => {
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
				80,
			);
			expect(response.ok).toBe(false);
			if (!response.ok) {
				expect(response.code).toBe("COMMAND_OUTCOME_UNKNOWN");
				expect(response.error).toContain("80 ms");
			}
		} finally {
			navigation.resolve();
			await shutdown();
		}
	});

	test("config file timeout is respected", async () => {
		const config = testPaths();
		const navigation = Promise.withResolvers<void>();
		const page = mockPage({ goto: mock(() => navigation.promise) });
		const { shutdown } = await startServer(
			mockDeps(page, { config: { environments: {}, timeout: 150 } }),
			config,
			async () => {},
		);

		try {
			const response = await sendCommand(config.socketPath, "goto", [
				"https://slow.example.com",
			]);
			expect(response.ok).toBe(false);
			if (!response.ok) {
				expect(response.code).toBe("COMMAND_OUTCOME_UNKNOWN");
				expect(response.error).toContain("150 ms");
			}
		} finally {
			navigation.resolve();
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
			{ statePath: join(config.dir, "tabs.json") },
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
		const statePath = join(config.dir, "tabs.json");
		const { shutdown } = await startServer(
			mockDeps(mockPage()),
			config,
			async () => {},
			{ statePath },
		);

		try {
			rmSync(statePath);
			mkdirSync(statePath);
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

			rmSync(statePath, { recursive: true });
			expect(await sendCommand(config.socketPath, shutdownCommand)).toEqual({
				ok: true,
				format: "json",
				data: { checkpoint: "saved" },
			});
			expect(await Bun.file(statePath).json()).toMatchObject({
				tabs: [{ url: "https://example.com" }],
			});
		} finally {
			await shutdown();
		}
	});
});
