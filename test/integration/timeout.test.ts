import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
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
