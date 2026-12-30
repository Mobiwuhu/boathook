import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { pluginError } from "@boathook/plugin-sdk";
import { resolveConfig } from "../packages/core/src/config/session.ts";
import { createSessionWriter } from "../packages/core/src/daemon/checkpoint.ts";
import type { ServerDeps } from "../packages/core/src/daemon/execute.ts";
import { MAX_SOCKET_REQUEST_BYTES } from "../packages/core/src/daemon/server.ts";
import { socketListening } from "../packages/core/src/ipc/client.ts";
import {
	idleShutdownCommand,
	instanceCommand,
	type Response,
	shutdownCommand,
} from "../packages/core/src/ipc/protocol.ts";
import type { ActionCompleted } from "../packages/core/src/runtime/action.ts";
import { createUsageClock } from "../packages/core/src/session/usage.ts";
import { sessionStore } from "../packages/core/src/storage/index.ts";
import { displayFixture } from "./support/display.ts";
import { documentFixture } from "./support/refs.ts";
import { startTestServer as startServer } from "./support/session-server.ts";
import { socketCall, socketTestDirectory } from "./support/socket-command.ts";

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

const mainFrameSentinel = {};

function mockPage(overrides: Record<string, unknown> = {}) {
	const page = {
		goto: mock((_url: string, _options: { timeout: number }) =>
			Promise.resolve(),
		),
		waitForLoadState: mock(
			async (_state: string, _options: { timeout: number }) => {},
		),
		title: mock(() => Promise.resolve("Mock Title")),
		innerText: mock(() => Promise.resolve("Mock body text")),
		on: mock(() => {}),
		mainFrame: mock(() => mainFrameSentinel),
		url: mock(() => "https://example.com"),
		...overrides,
	};
	return page as typeof page & ServerDeps["page"];
}

function mockContext(overrides: Record<string, unknown> = {}) {
	return {
		storageState: mock(() => Promise.resolve({ cookies: [], origins: [] })),
		addCookies: mock(() => Promise.resolve()),
		newPage: mock(() => Promise.resolve(mockPage())),
		...overrides,
	} as never;
}

function displayDeps(overrides: Record<string, unknown> = {}) {
	const { methods, client, actual, send } = displayFixture();
	const page = mockPage({ ...methods, ...overrides });
	const deps = mockDeps(page, {
		context: mockContext({ newCDPSession: async () => client }),
	});
	return { page, deps, actual, send };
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

beforeEach(() => {
	mkdirSync(TEST_DIR, { recursive: true });
});

afterEach(() => {
	rmSync(TEST_DIR, { recursive: true, force: true });
});

/** Poll until the given mock has been called, or the timeout expires. */
async function waitUntilCalled(
	mockFn: { mock: { calls: unknown[] } },
	timeoutMs = 2000,
): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline && !mockFn.mock.calls.length) {
		await Bun.sleep(20);
	}
	return mockFn.mock.calls.length > 0;
}

function sendCommand(
	socketPath: string,
	cmd: string,
	args: string[] = [],
): Promise<Response> {
	let call: Record<string, unknown>;
	try {
		call = args.length ? socketCall({ cmd, args }) : { command: cmd };
	} catch (error) {
		return Promise.resolve(pluginError(error));
	}
	return new Promise((resolve, reject) => {
		let settled = false;
		const settle = (fn: () => void) => {
			if (!settled) {
				settled = true;
				fn();
			}
		};

		const client = connect(socketPath, () => {
			client.write(`${JSON.stringify(call)}\n`);
		});

		let buffer = "";
		client.on("data", (chunk) => {
			buffer += chunk.toString();
			const newlineIndex = buffer.indexOf("\n");
			if (newlineIndex === -1) return;
			const line = buffer.slice(0, newlineIndex).trim();
			client.end();
			settle(() => {
				try {
					resolve(JSON.parse(line));
				} catch {
					reject(new Error(`Failed to parse response: ${buffer}`));
				}
			});
		});
		client.on("end", () => {
			if (!settled) {
				settle(() => reject(new Error(`Failed to parse response: ${buffer}`)));
			}
		});
		client.on("error", (err) => {
			settle(() => reject(err));
		});
	});
}

function sendCommandsOnSingleConnection(
	socketPath: string,
	requests: Array<{ cmd: string; args?: string[] }>,
	timeoutMs = 5_000,
): Promise<Response[]> {
	return new Promise((resolve, reject) => {
		const responses: Response[] = [];
		let buffer = "";
		let settled = false;

		const settle = (fn: () => void) => {
			if (!settled) {
				settled = true;
				fn();
			}
		};

		const client = connect(socketPath, () => {
			for (const request of requests) {
				client.write(`${JSON.stringify(socketCall(request))}\n`);
			}
		});

		const timer = setTimeout(() => {
			settle(() => {
				client.destroy();
				reject(
					new Error(
						`Timed out waiting for ${requests.length} responses on one connection`,
					),
				);
			});
		}, timeoutMs);

		client.on("data", (chunk) => {
			buffer += chunk.toString();
			while (buffer.includes("\n")) {
				const newlineIndex = buffer.indexOf("\n");
				const line = buffer.slice(0, newlineIndex).trim();
				buffer = buffer.slice(newlineIndex + 1);
				if (!line) continue;
				responses.push(JSON.parse(line) as Response);
				if (responses.length === requests.length) {
					clearTimeout(timer);
					client.end();
					settle(() => resolve(responses));
				}
			}
		});

		client.on("error", (err) => {
			clearTimeout(timer);
			settle(() => reject(err));
		});

		client.on("end", () => {
			if (responses.length !== requests.length) {
				clearTimeout(timer);
				settle(() =>
					reject(
						new Error(
							`Connection closed after ${responses.length}/${requests.length} responses`,
						),
					),
				);
			}
		});
	});
}

function sendRawRequest(
	socketPath: string,
	payload: Record<string, unknown>,
): Promise<unknown> {
	return new Promise((resolve, reject) => {
		let settled = false;
		const settle = (fn: () => void) => {
			if (!settled) {
				settled = true;
				fn();
			}
		};

		const client = connect(socketPath, () => {
			client.write(`${JSON.stringify(socketCall(payload))}\n`);
		});

		let buffer = "";
		client.on("data", (chunk) => {
			buffer += chunk.toString();
			const newlineIndex = buffer.indexOf("\n");
			if (newlineIndex === -1) return;
			const line = buffer.slice(0, newlineIndex).trim();
			client.end();
			settle(() => {
				try {
					resolve(JSON.parse(line));
				} catch {
					reject(new Error(`Failed to parse response: ${buffer}`));
				}
			});
		});
		client.on("end", () => {
			if (!settled) {
				settle(() => reject(new Error(`Failed to parse response: ${buffer}`)));
			}
		});
		client.on("error", (err) => {
			settle(() => reject(err));
		});
	});
}

function sendOversizedRequest(socketPath: string): Promise<void> {
	return new Promise((resolve, reject) => {
		const client = connect(socketPath);
		const timer = setTimeout(() => {
			client.destroy();
			reject(new Error("Timed out waiting for oversized request close"));
		}, 2000);

		client.on("connect", () => {
			client.write(Buffer.alloc(MAX_SOCKET_REQUEST_BYTES + 1, "a"));
		});
		client.on("close", () => {
			clearTimeout(timer);
			resolve();
		});
		client.on("error", (err: Error & { code?: string }) => {
			if (err.code === "ECONNRESET" || err.code === "EPIPE") {
				return;
			}
			clearTimeout(timer);
			reject(err);
		});
	});
}

describe("daemon server", () => {
	test("a session can count actions alongside a recording without seeing private step labels", async () => {
		const config = testPaths();
		const page = mockPage({
			screencast: {
				start: async ({ path }: { path: string }) => ({
					dispose: async () => {
						await Bun.write(path, "capture");
					},
				}),
			},
		});
		const events: ActionCompleted[] = [];
		const { shutdown } = await startServer(
			mockDeps(page),
			config,
			async () => {},
			{
				actionSinks: [
					() => {
						throw new Error("unavailable");
					},
					(event) => {
						events.push(event);
					},
				],
			},
		);
		const video = (...args: string[]) =>
			sendRawRequest(config.socketPath, { cmd: "video", args, json: true });
		try {
			expect(await video("start", "--size", "640x480")).toMatchObject({
				ok: true,
			});
			expect(
				await sendRawRequest(config.socketPath, {
					cmd: "title",
					step: "private",
				}),
			).toEqual({ ok: true, data: "Mock Title" });
			expect(
				await video("stop", "--out", join(config.dir, "sample.webm")),
			).toMatchObject({
				ok: true,
				data: { actions: [{ kind: "step", label: "private" }] },
			});
			expect(await sendCommand(config.socketPath, "title")).toMatchObject({
				ok: true,
			});
			expect(events).toEqual(
				[0, 1].map(() => ({
					cmd: "title",
					traceId: expect.any(String),
					startedAt: expect.any(Number),
					completedAt: expect.any(Number),
				})),
			);
			expect(events[0]?.traceId).not.toBe(events[1]?.traceId);
		} finally {
			await shutdown();
		}
	});

	test.each([
		[{ snapshotId: "s-outdated" }, "STALE_REF"],
		[{ tab: "t-missing" }, "TAB_GONE"],
		[{ tab: "missing" }, "TAB_NOT_FOUND"],
	] as const)("a rejected target %j never enters the page action", async (selector, code) => {
		const config = testPaths();
		const click = mock(async () => {});
		const page = mockPage({ locator: () => ({ click }) });
		const { shutdown } = await startServer(
			mockDeps(page),
			config,
			async () => {},
		);
		try {
			const result = await sendRawRequest(config.socketPath, {
				cmd: "click",
				args: ["#save"],
				...selector,
				json: true,
			});
			expect(result).toMatchObject({
				ok: false,
				code,
				exitCode: 2,
				report: { data: { action: { status: "not-started" } } },
			});
			const read = await sendRawRequest(config.socketPath, {
				cmd: "title",
				args: [],
				...selector,
				json: true,
			});
			expect(read).toMatchObject({ ok: false, code, exitCode: 2 });
			expect(read).not.toHaveProperty("report");
			expect(click).not.toHaveBeenCalled();
		} finally {
			await shutdown();
		}
	});

	test.each([
		"driver",
		"deadline",
	])("%s failure keeps observed requests and never repeats a click", async (failure) => {
		const config = testPaths();
		const events = new EventEmitter();
		const wait = Promise.withResolvers<void>();
		const clicked = mock(() =>
			events.emit("request", {
				method: () => "POST",
				url: () => "https://fixture.test/save?token=private",
				resourceType: () => "fetch",
				headers: () => ({}),
			}),
		);
		class Locator {
			async click() {
				clicked();
				if (failure === "deadline") await wait.promise;
				throw new Error("not started");
			}
		}
		const page = mockPage({
			locator: () => new Locator(),
			on: events.on.bind(events),
			off: events.off.bind(events),
		});
		const { shutdown } = await startServer(
			mockDeps(page),
			config,
			async () => {},
		);
		try {
			const result = await sendRawRequest(config.socketPath, {
				cmd: "click",
				args: ["#save"],
				observe: true,
				json: true,
				timeout: 300,
			});
			expect(result).toMatchObject({
				ok: false,
				...(failure === "driver"
					? { error: "not started" }
					: { code: "COMMAND_OUTCOME_UNKNOWN", exitCode: 3 }),
				report: {
					data: {
						action: { status: "unknown" },
						observation: {
							status: "skipped",
							network: {
								requests: 1,
								requestIds: [expect.any(String)],
								truncated: false,
								waitedMs: 0,
								settled: false,
								pending: [{ method: "POST", url: "/save" }],
							},
						},
					},
				},
			});
			expect(JSON.stringify(result)).not.toContain("private");
			expect(clicked).toHaveBeenCalledTimes(1);
			expect(await sendCommand(config.socketPath, "title")).toMatchObject({
				ok: true,
				data: "Mock Title",
			});
		} finally {
			wait.resolve();
			await shutdown();
		}
	});

	test("inspection traffic cannot keep an otherwise idle session alive", async () => {
		const config = { ...testPaths(), idleTimeoutMs: 300 };
		const stopped = mock(async () => {});
		const { shutdown } = await startServer(
			mockDeps(mockPage()),
			config,
			stopped,
		);
		try {
			const deadline = performance.now() + 1600;
			let inspections = 0;
			while (!stopped.mock.calls.length && performance.now() < deadline) {
				const result = await sendCommand(config.socketPath, "tab", [
					"list",
				]).catch((error) => {
					if (!stopped.mock.calls.length) throw error;
				});
				if (result?.ok) inspections++;
				await Bun.sleep(40);
			}
			expect(inspections).toBeGreaterThan(0);
			expect(stopped).toHaveBeenCalledTimes(1);
		} finally {
			await shutdown();
		}
	});

	test("responds to unknown commands with an error", async () => {
		const config = testPaths();
		const page = mockPage();
		const shutdownFn = mock(() => Promise.resolve());
		const { shutdown } = await startServer(mockDeps(page), config, shutdownFn);

		try {
			for (const cmd of ["dance", "quit", "disabled:check", "toString"]) {
				const response = await sendCommand(config.socketPath, cmd);
				expect(response).toMatchObject({
					ok: false,
					error: `Unknown command: ${cmd}`,
				});
			}
		} finally {
			await shutdown();
		}
	});

	test("authenticates requests before checking the command name", async () => {
		const config = testPaths();
		const { shutdown } = await startServer(
			mockDeps(mockPage(), { token: "session-token" }),
			config,
			async () => {},
		);
		try {
			for (const cmd of ["title", "dance", shutdownCommand]) {
				expect(await sendCommand(config.socketPath, cmd)).toEqual({
					ok: false,
					error: "Authentication failed: invalid or missing token.",
				});
			}
			expect(
				await sendRawRequest(config.socketPath, {
					cmd: "title",
					args: [],
					token: "session-token",
				}),
			).toEqual({ ok: true, data: "Mock Title" });
		} finally {
			await shutdown();
		}
	});

	test("handles multiple sequential requests on the same socket connection", async () => {
		const config = testPaths();
		const page = mockPage();
		const { shutdown } = await startServer(
			mockDeps(page),
			config,
			async () => {},
		);

		try {
			const responses = await sendCommandsOnSingleConnection(
				config.socketPath,
				[{ cmd: "title" }, { cmd: "title" }],
			);
			expect(responses).toEqual([
				{ ok: true, data: "Mock Title" },
				{ ok: true, data: "Mock Title" },
			]);
		} finally {
			await shutdown();
		}
	});

	test("refreshes the snapshot for the active tab", async () => {
		const config = testPaths();
		const ariaSnapshotJSON = mock(() =>
			Promise.resolve([{ role: "button", name: "Save" }]),
		);
		const page = mockPage({
			evaluate: async () => false,
			evaluateHandle: async () => documentFixture(),
			locator: mock(() => ({
				evaluateAll: async () => -1,
				ariaSnapshotJSON,
			})),
		});
		const { shutdown } = await startServer(
			mockDeps(page),
			config,
			async () => {},
		);

		try {
			const first = await sendCommand(config.socketPath, "snapshot");
			expect(first.ok).toBe(true);
			const second = await sendCommand(config.socketPath, "snapshot");
			expect(second.ok).toBe(true);
			await sendCommand(config.socketPath, "text");
			const third = await sendCommand(config.socketPath, "snapshot");
			expect(third.ok).toBe(true);
			expect(ariaSnapshotJSON).toHaveBeenCalledTimes(3);

			await sendCommand(config.socketPath, "goto", ["https://example.com"]);
			const afterGoto = await sendCommand(config.socketPath, "snapshot");
			expect(afterGoto.ok).toBe(true);
			expect(ariaSnapshotJSON).toHaveBeenCalledTimes(4);
		} finally {
			await shutdown();
		}
	});

	test("reuses a scratch page across repeated benchmark commands", async () => {
		const config = testPaths();
		const scratchPage = mockPage({
			screenshot: mock(() => Promise.resolve()),
			locator: mock(() => ({
				click: mock(() => Promise.resolve()),
				fill: mock(() => Promise.resolve()),
				ariaSnapshotJSON: mock(() =>
					Promise.resolve([{ role: "button", name: "Bench" }]),
				),
			})),
			evaluate: async () => false,
			evaluateHandle: async () => documentFixture(),
			close: mock(() => Promise.resolve()),
		});
		const openScratchPage = mock(() => Promise.resolve(scratchPage));
		const ctx = mockContext({ newPage: openScratchPage });
		const page = mockPage();
		const { shutdown } = await startServer(
			mockDeps(page, { context: ctx }),
			config,
			async () => {},
		);

		try {
			const first = await sendCommand(config.socketPath, "benchmark", [
				"--iterations",
				"1",
			]);
			expect(first.ok).toBe(true);
			const second = await sendCommand(config.socketPath, "benchmark", [
				"--iterations",
				"1",
			]);
			expect(second.ok).toBe(true);
			expect(openScratchPage).toHaveBeenCalledTimes(1);
			expect(scratchPage.close).not.toHaveBeenCalled();
		} finally {
			await shutdown();
		}
	});

	test("the command watchdog allows ten seconds past the execution deadline and disarms on completion", async () => {
		const config = testPaths();
		const watchDeadline = mock((_deadline: number | undefined) => {});
		const { shutdown } = await startServer(
			mockDeps(mockPage()),
			config,
			async () => {},
			{ watchDeadline },
		);
		try {
			const timeout = 1_200;
			const start = performance.now();
			const reply = await sendRawRequest(config.socketPath, {
				cmd: "title",
				timeout,
			});
			const end = performance.now();
			expect(reply).toEqual({ ok: true, data: "Mock Title" });
			const deadline = watchDeadline.mock.calls[0]?.[0];
			expect(deadline).toBeGreaterThanOrEqual(start + timeout + 10_000);
			expect(deadline).toBeLessThanOrEqual(end + timeout + 10_000);
			expect(watchDeadline.mock.calls.at(-1)?.[0]).toBeUndefined();
		} finally {
			await shutdown();
		}
	});

	test("handles goto command", async () => {
		const config = testPaths();
		const page = mockPage();
		const { shutdown } = await startServer(
			mockDeps(page),
			config,
			async () => {},
		);

		try {
			const response = await sendCommand(config.socketPath, "goto", [
				"https://example.com",
			]);
			expect(response).toEqual({
				ok: true,
				data: "Mock Title\nURL https://example.com",
			});
			expect(page.goto).toHaveBeenCalledWith("https://example.com", {
				waitUntil: "domcontentloaded",
				signal: expect.any(AbortSignal),
				timeout: expect.any(Number),
			});
			expect(page.goto.mock.calls[0]?.[1].timeout).toBe(60_000);
			expect(page.waitForLoadState).toHaveBeenCalledWith("load", {
				timeout: 5_000,
				signal: expect.any(AbortSignal),
			});
		} finally {
			await shutdown();
		}
	});

	test("goto keeps its default under a short session timeout and honors both CLI limits", async () => {
		const config = testPaths();
		const page = mockPage();
		const { shutdown } = await startServer(
			mockDeps(page, { config: { timeout: 1_500 } }),
			config,
			async () => {},
		);
		try {
			const request = { cmd: "goto", args: ["https://example.com"] };
			expect(await sendRawRequest(config.socketPath, request)).toMatchObject({
				ok: true,
			});
			expect(page.goto.mock.calls[0]?.[1].timeout).toBe(60_000);
			expect(page.waitForLoadState.mock.calls[0]?.[1].timeout).toBe(5_000);
			expect(
				await sendRawRequest(config.socketPath, {
					...request,
					timeout: 90_000,
				}),
			).toMatchObject({ ok: true });
			expect(page.goto.mock.calls[1]?.[1].timeout).toBeGreaterThan(60_000);
			expect(page.waitForLoadState.mock.calls[1]?.[1].timeout).toBe(5_000);
			expect(
				await sendRawRequest(config.socketPath, { ...request, timeout: 1_500 }),
			).toMatchObject({ ok: true });
			const timeout = page.goto.mock.calls[2]?.[1].timeout;
			if (timeout === undefined) throw Error("missing goto timeout");
			expect(timeout).toBeLessThan(1_500);
			expect(
				page.waitForLoadState.mock.calls[2]?.[1].timeout,
			).toBeLessThanOrEqual(timeout);
		} finally {
			await shutdown();
		}
	});

	test("handles text command", async () => {
		const config = testPaths();
		const page = mockPage();
		const { shutdown } = await startServer(
			mockDeps(page),
			config,
			async () => {},
		);

		try {
			const response = await sendCommand(config.socketPath, "text");
			expect(response).toEqual({ ok: true, data: "Mock body text" });
		} finally {
			await shutdown();
		}
	});

	test("admits commands only after publishing the running session", async () => {
		const config = testPaths();
		let response: Response | undefined;
		const { shutdown } = await startServer(
			mockDeps(mockPage()),
			config,
			async () => {},
			{
				async publish() {
					response = await sendCommand(config.socketPath, "title");
				},
			},
		);
		try {
			expect(response).toMatchObject({
				ok: false,
				code: "COMMAND_NOT_STARTED",
			});
			expect(await sendCommand(config.socketPath, "title")).toEqual({
				ok: true,
				data: "Mock Title",
			});
		} finally {
			await shutdown();
		}
	});

	test("closes the socket when startup is canceled during publication", async () => {
		const config = testPaths();
		const startup = new AbortController();
		const starting = startServer(mockDeps(mockPage()), config, async () => {}, {
			startupSignal: startup.signal,
			async publish() {
				startup.abort(new Error("fixture canceled startup"));
			},
		});
		try {
			await expect(starting).rejects.toThrow("fixture canceled startup");
			expect(existsSync(config.socketPath)).toBe(false);
		} finally {
			await starting.then(
				({ shutdown }) => shutdown(),
				() => {},
			);
		}
	});

	test("idle shutdown rejects a different instance, in-flight work and stale usage", async () => {
		const config = { ...testPaths(), idleTimeoutMs: 0 };
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const page = mockPage({
			title: async () => {
				entered.resolve();
				await release.promise;
				return "Done";
			},
		});
		let now = Date.now();
		const usage = createUsageClock(
			null,
			() => {},
			() => now,
		);
		usage.touch();
		const stopped = mock(async () => {});
		const { shutdown } = await startServer(mockDeps(page), config, stopped, {
			usage,
		});
		const stop = (input?: object) =>
			sendRawRequest(config.socketPath, { cmd: idleShutdownCommand, input });
		const skipped = { ok: false, code: "COMMAND_NOT_STARTED" };
		try {
			const reply = await sendCommand(config.socketPath, instanceCommand);
			if (!reply.ok) throw new Error(reply.error);
			const { id, lastUsedAt } = reply.data as {
				id: string;
				lastUsedAt: string;
			};
			await expect(stop()).resolves.toMatchObject(skipped);
			await expect(
				stop({ id: crypto.randomUUID(), lastUsedAt }),
			).resolves.toMatchObject(skipped);
			const work = sendCommand(config.socketPath, "title");
			await entered.promise;
			// The stamp still matches while the command owns the scheduler.
			await expect(stop({ id, lastUsedAt })).resolves.toMatchObject(skipped);
			now += 1_000;
			release.resolve();
			await expect(work).resolves.toMatchObject({ ok: true, data: "Done" });
			expect(usage.lastUsedAt).not.toBe(lastUsedAt);
			await expect(stop({ id, lastUsedAt })).resolves.toMatchObject(skipped);
			expect(stopped).not.toHaveBeenCalled();
			await expect(
				stop({ id, lastUsedAt: usage.lastUsedAt }),
			).resolves.toMatchObject({ ok: true });
			expect(stopped).toHaveBeenCalledTimes(1);
		} finally {
			release.resolve();
			await shutdown();
		}
	});

	test.each([
		"normal",
		"crash",
		"cleanup",
		"write",
	])("activity is committed after browser cleanup and before socket release: %s", async (scenario) => {
		const config = testPaths();
		let saved: string | undefined;
		let now = 1000;
		const clock = createUsageClock(
			null,
			(time) => {
				saved = time;
			},
			() => now,
		);
		clock.touch();
		let cleaned = false;
		const save = mock(async () => {
			expect(cleaned).toBe(true);
			expect(existsSync(config.socketPath)).toBe(true);
			if (scenario === "write") throw new Error("disk full");
			clock.save();
		});
		const exit = mock((_code: number) => {});
		const { shutdown } = await startServer(
			mockDeps(mockPage()),
			config,
			async () => {
				cleaned = true;
				now = 2000;
				if (scenario === "cleanup") throw new Error("cleanup failed");
			},
			{ usage: { ...clock, save }, onExit: exit },
		);
		if (scenario === "crash") await shutdown({ reason: "chrome-disconnected" });
		else {
			const response = await sendCommand(config.socketPath, shutdownCommand);
			expect(response.ok).toBe(scenario === "normal");
			if (scenario === "write")
				expect(response).toMatchObject({
					code: "STOP_FAILED",
					error: expect.stringContaining("The session stopped"),
				});
		}
		await waitUntilCalled(exit);
		expect(exit).toHaveBeenCalledWith(scenario === "normal" ? 0 : 1);
		expect(save).toHaveBeenCalledTimes(1);
		if (scenario === "write") expect(saved).toBeUndefined();
		else
			expect(saved).toBe(
				new Date(scenario === "normal" ? 1000 : 2000).toISOString(),
			);
		expect(existsSync(config.socketPath)).toBe(false);
	});

	test("handles the shutdown request and cleans up", async () => {
		const config = testPaths();
		const page = mockPage();
		const shutdownCb = mock(() => Promise.resolve());
		const exitCb = mock(() => {});
		const record = {
			name: "qa",
			config: await resolveConfig({}, config.dir, {}),
		};
		const directory = join(config.dir, "sessions", "qa");
		const writer = createSessionWriter(directory, null);
		const store = sessionStore(directory);
		const checkpoint = mock(writer.checkpoint);
		await startServer(mockDeps(page), config, shutdownCb, {
			onExit: exitCb,
			async publish(tabs) {
				writer.publish(record, tabs);
			},
			checkpoint,
		});
		expect(checkpoint).not.toHaveBeenCalled();
		expect(store.read()).toMatchObject({
			record: { name: "qa" },
			tabs: { tabs: [{ url: "https://example.com" }] },
		});

		const response = await sendCommand(config.socketPath, shutdownCommand);
		expect(response).toEqual({
			ok: true,
			format: "json",
			data: { checkpoint: "saved" },
		});
		expect(shutdownCb).toHaveBeenCalled();
		expect(checkpoint).toHaveBeenCalledTimes(1);
		expect(store.read()?.tabs).toMatchObject({
			tabs: [{ url: "https://example.com" }],
		});

		await waitUntilCalled(exitCb);
		expect(existsSync(config.socketPath)).toBe(false);
	});

	test("leaves managed pages open until context cleanup on session shutdown", async () => {
		const close = mock(async () => {});
		const page = mockPage({ close });
		const cleanup = mock(async () => {
			expect(close).not.toHaveBeenCalled();
		});
		const { shutdown } = await startServer(
			mockDeps(page),
			testPaths(),
			cleanup,
		);
		await Promise.all([shutdown(), shutdown()]);
		expect(cleanup).toHaveBeenCalledTimes(1);
		expect(close).not.toHaveBeenCalled();
	});

	test("reports a shutdown failure after resource cleanup settles", async () => {
		const config = testPaths();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const exit = mock(() => {});
		const { shutdown } = await startServer(
			mockDeps(mockPage()),
			config,
			async () => {
				entered.resolve();
				await release.promise;
				throw new Error("fixture cleanup failed");
			},
			{ onExit: exit },
		);
		let finished = false;
		const receipt = sendCommand(config.socketPath, shutdownCommand).then(
			(response) => {
				finished = true;
				return response;
			},
		);
		try {
			await entered.promise;
			expect(await sendCommand(config.socketPath, "title")).toMatchObject({
				ok: false,
				code: "COMMAND_NOT_STARTED",
			});
			expect(finished).toBe(false);
			release.resolve();
			expect(await receipt).toMatchObject({ ok: false, code: "STOP_FAILED" });
			await waitUntilCalled(exit);
			expect(exit).toHaveBeenCalledWith(1);
		} finally {
			release.resolve();
			await receipt.catch(() => {});
			await shutdown();
		}
	});

	test("shutdown makes the server unreachable after shutdown completes", async () => {
		const config = testPaths();
		const page = mockPage();
		const shutdownCb = mock(() => Promise.resolve());
		await startServer(mockDeps(page), config, shutdownCb, {
			onExit: () => {},
		});

		await sendCommand(config.socketPath, shutdownCommand);

		// Wait for shutdown to complete
		await waitUntilCalled(shutdownCb);

		// Server should be closed — new connections should fail
		const err = await sendCommand(config.socketPath, "title").catch(
			(e: Error) => e,
		);
		expect(err).toBeInstanceOf(Error);
	});

	test("concurrent shutdown requests only trigger shutdown once", async () => {
		const config = testPaths();
		const page = mockPage();
		const shutdownCb = mock(() => Promise.resolve());
		const exitCb = mock(() => {});
		await startServer(mockDeps(page), config, shutdownCb, {
			onExit: exitCb,
		});

		// Send two shutdown requests concurrently. The second may arrive after
		// the first has already triggered shutdown and closed the server,
		// so we tolerate connection errors on the second call.
		const results = await Promise.allSettled([
			sendCommand(config.socketPath, shutdownCommand),
			sendCommand(config.socketPath, shutdownCommand),
		]);

		// At least one must succeed with the shutdown response
		const successes = results.filter(
			(r): r is PromiseFulfilledResult<Response> =>
				r.status === "fulfilled" && r.value.ok === true,
		);
		expect(successes.length).toBeGreaterThanOrEqual(1);

		// The other may also succeed, or fail with a connection error
		for (const r of results) {
			if (r.status === "rejected") {
				expect(r.reason).toBeInstanceOf(Error);
			}
		}

		await waitUntilCalled(exitCb);

		// shutdownOnce guard ensures shutdown runs exactly once
		expect(shutdownCb).toHaveBeenCalledTimes(1);
		expect(exitCb).toHaveBeenCalledTimes(1);
	});

	test("keeps the profile owned until shutdown cleanup has finished", async () => {
		const config = testPaths();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { shutdown } = await startServer(
			mockDeps(mockPage()),
			config,
			async () => {
				entered.resolve();
				await release.promise;
			},
		);
		const closing = shutdown();
		try {
			await entered.promise;
			expect(await socketListening(config.socketPath)).toBe(true);
			expect(
				await sendCommand(config.socketPath, instanceCommand),
			).toMatchObject({
				ok: true,
				data: { pid: process.pid, socketPath: config.socketPath },
			});
			expect(await sendCommand(config.socketPath, "title")).toMatchObject({
				ok: false,
				code: "COMMAND_NOT_STARTED",
			});
		} finally {
			release.resolve();
			await closing;
		}
		expect(await socketListening(config.socketPath)).toBe(false);
	});

	test("handles malformed JSON gracefully", async () => {
		const config = testPaths();
		const page = mockPage();
		const { shutdown } = await startServer(
			mockDeps(page),
			config,
			async () => {},
		);

		try {
			const response = await sendCommand(config.socketPath, "" as never);
			// parseRequest will throw on this
			expect(response.ok).toBe(false);
		} finally {
			await shutdown();
		}
	});

	test("closes connections with oversized request buffers", async () => {
		const config = testPaths();
		const page = mockPage();
		const { shutdown } = await startServer(
			mockDeps(page),
			config,
			async () => {},
		);

		try {
			await sendOversizedRequest(config.socketPath);
			const response = await sendCommand(config.socketPath, "title");
			expect(response).toEqual({ ok: true, data: "Mock Title" });
		} finally {
			await shutdown();
		}
	});

	test("handles screenshot command", async () => {
		const config = testPaths();
		const { deps } = displayDeps();
		const { shutdown } = await startServer(deps, config, async () => {});

		try {
			const response = await sendCommand(config.socketPath, "screenshot", [
				"take",
				"--out",
				join(config.dir, "test-shot.png"),
			]);
			expect(response.ok).toBe(true);
			if (response.ok) {
				expect(response.data).toContain("test-shot.png");
			}
		} finally {
			await shutdown();
		}
	});

	test("handles console command with empty buffer", async () => {
		const config = testPaths();
		const page = mockPage();
		const { shutdown } = await startServer(
			mockDeps(page),
			config,
			async () => {},
		);

		try {
			const response = await sendCommand(config.socketPath, "console");
			expect(response).toEqual({ ok: true, data: "No console messages." });
		} finally {
			await shutdown();
		}
	});

	test("handles network command with empty buffer", async () => {
		const config = testPaths();
		const page = mockPage();
		const { shutdown } = await startServer(
			mockDeps(page),
			config,
			async () => {},
		);

		try {
			const response = await sendCommand(config.socketPath, "network", [
				"requests",
			]);
			expect(response).toEqual({ ok: true, data: "No matching requests." });
		} finally {
			await shutdown();
		}
	});

	test("handles Playwright errors without crashing", async () => {
		const config = testPaths();
		const page = mockPage({
			goto: mock(() =>
				Promise.reject(new Error("net::ERR_CONNECTION_REFUSED")),
			),
			title: mock(() => Promise.resolve("")),
		});
		const { shutdown } = await startServer(
			mockDeps(page),
			config,
			async () => {},
		);

		try {
			const response = await sendCommand(config.socketPath, "goto", [
				"https://bad.invalid",
			]);
			expect(response.ok).toBe(false);
			if (!response.ok) {
				expect(response.error).toContain("net::ERR_CONNECTION_REFUSED");
			}

			// Server should still be alive — send another command
			const response2 = await sendCommand(config.socketPath, "text");
			expect(response2.ok).toBe(true);
		} finally {
			await shutdown();
		}
	});

	test("handles tab list command", async () => {
		const config = testPaths();
		const page = mockPage();
		const { shutdown } = await startServer(
			mockDeps(page),
			config,
			async () => {},
		);

		try {
			const response = await sendCommand(config.socketPath, "tab", ["list"]);
			expect(response.ok).toBe(true);
			if (response.ok) {
				expect(response.data).toContain("[active]");
				expect(response.data).toContain("1.");
			}
		} finally {
			await shutdown();
		}
	});

	test("lists an empty session and rejects switching to a missing tab", async () => {
		const config = testPaths();
		const events = new EventEmitter();
		let closed = false;
		const page = mockPage({
			once: events.once.bind(events),
			isClosed: () => closed,
		});
		const { shutdown } = await startServer(
			mockDeps(page),
			config,
			async () => {},
		);
		try {
			closed = true;
			expect(events.emit("close")).toBe(true);
			expect(await sendCommand(config.socketPath, "tab", ["list"])).toEqual({
				ok: true,
				data: "",
			});
			expect(
				await sendRawRequest(config.socketPath, {
					cmd: "tab",
					args: ["switch"],
					tab: "t-missing",
				}),
			).toMatchObject({ ok: false, code: "TAB_GONE" });
		} finally {
			await shutdown();
		}
	});

	test("handles auth-state save command", async () => {
		const config = testPaths();
		const page = mockPage();
		const ctx = mockContext();
		const { shutdown } = await startServer(
			mockDeps(page, { context: ctx }),
			config,
			async () => {},
		);

		try {
			const savePath = join(config.dir, "auth.json");
			const response = await sendCommand(config.socketPath, "auth-state", [
				"save",
				savePath,
			]);
			expect(response.ok).toBe(true);
			if (response.ok) {
				expect(response.data).toContain(savePath);
			}
		} finally {
			await shutdown();
		}
	});

	test("rejects undeclared arguments for title and snapshot", async () => {
		const config = testPaths();
		const { shutdown } = await startServer(
			mockDeps(mockPage()),
			config,
			async () => {},
		);
		try {
			const title = await sendCommand(config.socketPath, "title", [
				"unexpected",
			]);
			const snapshot = await sendCommand(config.socketPath, "snapshot", ["-x"]);
			for (const response of [title, snapshot]) {
				expect(response).toMatchObject({
					ok: false,
					code: "INVALID_ARGUMENTS",
					exitCode: 2,
				});
			}
		} finally {
			await shutdown();
		}
	});

	test("rejects unknown flags on goto", async () => {
		const config = testPaths();
		const page = mockPage();
		const { shutdown } = await startServer(
			mockDeps(page),
			config,
			async () => {},
		);

		try {
			const response = await sendCommand(config.socketPath, "goto", [
				"https://example.com",
				"--headless",
			]);
			expect(response.ok).toBe(false);
			if (!response.ok) {
				expect(response.error).toContain("Unknown flag");
				expect(response.error).toContain("--headless");
				expect(response.error).toContain("boathook help goto");
			}
		} finally {
			await shutdown();
		}
	});

	test("validates goto's URL and viewport option before navigating", async () => {
		const config = testPaths();
		const goto = mock(() => Promise.resolve());
		const finalUrl = "https://example.com/landing";
		const { deps } = displayDeps({ goto, url: () => finalUrl });
		const { shutdown } = await startServer(deps, config, async () => {});
		try {
			const url = "https://example.com";
			for (const args of [[], [url, "extra"], [url, "--viewport"]]) {
				expect(
					await sendCommand(config.socketPath, "goto", args),
				).toMatchObject({
					ok: false,
					code: "INVALID_ARGUMENTS",
					exitCode: 2,
				});
			}
			expect(goto).not.toHaveBeenCalled();
			expect(
				await sendCommand(config.socketPath, "goto", [
					"--viewport",
					"640x480",
					url,
				]),
			).toMatchObject({
				ok: true,
				data: `Mock Title [640x480]\nURL ${finalUrl}`,
			});
			expect(goto).toHaveBeenCalledWith(url, expect.any(Object));
		} finally {
			await shutdown();
		}
	});

	test("rejects unknown flags on screenshot", async () => {
		const config = testPaths();
		const page = mockPage();
		const { shutdown } = await startServer(
			mockDeps(page),
			config,
			async () => {},
		);

		try {
			const response = await sendCommand(config.socketPath, "screenshot", [
				"take",
				"--verbose",
			]);
			expect(response.ok).toBe(false);
			if (!response.ok) {
				expect(response.error).toContain("--verbose");
			}
		} finally {
			await shutdown();
		}
	});

	test("accepts known flags on screenshot", async () => {
		const config = testPaths();
		const { deps } = displayDeps();
		const { shutdown } = await startServer(deps, config, async () => {});

		try {
			const response = await sendCommand(config.socketPath, "screenshot", [
				"take",
				"--full",
				"--out",
				join(config.dir, "full.png"),
			]);
			expect(response.ok).toBe(true);
		} finally {
			await shutdown();
		}
	});

	test("rejects multiple unknown flags", async () => {
		const config = testPaths();
		const page = mockPage();
		const { shutdown } = await startServer(
			mockDeps(page),
			config,
			async () => {},
		);

		try {
			const response = await sendCommand(config.socketPath, "goto", [
				"https://example.com",
				"--headless",
				"--verbose",
			]);
			expect(response.ok).toBe(false);
			if (!response.ok) {
				expect(response.error).toContain("Unknown flags");
				expect(response.error).toContain("--headless");
				expect(response.error).toContain("--verbose");
			}
		} finally {
			await shutdown();
		}
	});

	test("skips flag validation for eval (freeform args)", async () => {
		const config = testPaths();
		const page = mockPage({
			evaluate: mock(() => Promise.resolve("test")),
		});
		const { shutdown } = await startServer(
			mockDeps(page),
			config,
			async () => {},
		);

		try {
			const response = await sendCommand(config.socketPath, "eval", [
				"document.querySelector('--custom')",
			]);
			expect(response.ok).toBe(true);
		} finally {
			await shutdown();
		}
	});

	test("goto with --viewport resizes before navigating", async () => {
		const config = testPaths();
		const { deps, actual, page } = displayDeps();
		const { shutdown } = await startServer(deps, config, async () => {});

		try {
			const response = await sendCommand(config.socketPath, "goto", [
				"https://example.com",
				"--viewport",
				"320x568",
			]);
			expect(response.ok).toBe(true);
			expect(actual).toMatchObject({
				width: 320,
				height: 568,
			});
			expect(page.goto).toHaveBeenCalledWith("https://example.com", {
				waitUntil: "domcontentloaded",
				signal: expect.any(AbortSignal),
				timeout: expect.any(Number),
			});
			expect(page.goto.mock.calls[0]?.[1].timeout).toBe(60_000);
		} finally {
			await shutdown();
		}
	});

	test("goto with --preset resizes before navigating", async () => {
		const config = testPaths();
		const { deps, actual } = displayDeps();
		const { shutdown } = await startServer(deps, config, async () => {});

		try {
			const response = await sendCommand(config.socketPath, "goto", [
				"https://example.com",
				"--preset",
				"mobile",
			]);
			expect(response.ok).toBe(true);
			expect(actual).toMatchObject({
				width: 375,
				height: 667,
			});
		} finally {
			await shutdown();
		}
	});

	test("goto with --device resizes before navigating", async () => {
		const config = testPaths();
		const { deps, actual, page } = displayDeps();
		const { shutdown } = await startServer(deps, config, async () => {});

		try {
			const response = await sendCommand(config.socketPath, "goto", [
				"https://example.com",
				"--device",
				"iPhone SE",
			]);
			expect(response.ok).toBe(true);
			expect(actual).toMatchObject({
				width: 320,
				height: 568,
				touchPoints: 5,
				dpr: 2,
			});
			expect(page.goto).toHaveBeenCalled();
		} finally {
			await shutdown();
		}
	});

	test("goto with invalid --viewport returns error", async () => {
		const config = testPaths();
		const { deps, send, page } = displayDeps();
		const { shutdown } = await startServer(deps, config, async () => {});

		try {
			send.mockClear();
			const response = await sendCommand(config.socketPath, "goto", [
				"https://example.com",
				"--viewport",
				"notasize",
			]);
			expect(response.ok).toBe(false);
			expect(page.goto).not.toHaveBeenCalled();
			expect(
				send.mock.calls.some(([name]) => name.startsWith("Emulation.")),
			).toBe(false);
			if (!response.ok) {
				expect(response.error).toContain("Expected WxH");
			}
		} finally {
			await shutdown();
		}
	});

	test("goto includes viewport size in response", async () => {
		const config = testPaths();
		const { deps } = displayDeps();
		const { shutdown } = await startServer(deps, config, async () => {});

		try {
			const response = await sendCommand(config.socketPath, "goto", [
				"https://example.com",
				"--viewport",
				"320x568",
			]);
			expect(response.ok).toBe(true);
			if (response.ok) {
				expect(response.data).toContain("320x568");
			}
		} finally {
			await shutdown();
		}
	});

	test("handles login command without config", async () => {
		const config = testPaths();
		const page = mockPage();
		const { shutdown } = await startServer(
			mockDeps(page),
			config,
			async () => {},
		);

		try {
			const response = await sendCommand(config.socketPath, "login", [
				"--env",
				"staging",
			]);
			expect(response.ok).toBe(false);
			if (!response.ok) {
				expect(response.error).toContain("session configuration");
			}
		} finally {
			await shutdown();
		}
	});

	test("handles url command", async () => {
		const config = testPaths();
		const page = mockPage();
		const { shutdown } = await startServer(
			mockDeps(page),
			config,
			async () => {},
		);

		try {
			const response = await sendCommand(config.socketPath, "url");
			expect(response.ok).toBe(true);
			if (response.ok) {
				expect(response.data).toBe("https://example.com");
			}
		} finally {
			await shutdown();
		}
	});

	test("handles back command", async () => {
		const config = testPaths();
		const cdpClient = {
			once() {},
			on() {},
			send: mock(() => Promise.resolve({ currentIndex: 1, entries: [{}, {}] })),
			detach: mock(() => Promise.resolve()),
		};
		const page = mockPage({
			goBack: mock(() => Promise.resolve()),
			evaluate: mock(async () => {}),
		});
		const context = mockContext({
			newCDPSession: mock(() => Promise.resolve(cdpClient)),
		});
		const { shutdown } = await startServer(
			mockDeps(page, { context }),
			config,
			async () => {},
		);

		try {
			const response = await sendCommand(config.socketPath, "back");
			expect(response.ok).toBe(true);
		} finally {
			await shutdown();
		}
	});

	test("handles forward command", async () => {
		const config = testPaths();
		const cdpClient = {
			once() {},
			on() {},
			send: mock(() => Promise.resolve({ currentIndex: 0, entries: [{}, {}] })),
			detach: mock(() => Promise.resolve()),
		};
		const page = mockPage({
			goForward: mock(() => Promise.resolve()),
			evaluate: mock(async () => {}),
		});
		const context = mockContext({
			newCDPSession: mock(() => Promise.resolve(cdpClient)),
		});
		const { shutdown } = await startServer(
			mockDeps(page, { context }),
			config,
			async () => {},
		);

		try {
			const response = await sendCommand(config.socketPath, "forward");
			expect(response.ok).toBe(true);
		} finally {
			await shutdown();
		}
	});

	test("handles reload command", async () => {
		const config = testPaths();
		const page = mockPage({
			reload: mock(() => Promise.resolve()),
		});
		const { shutdown } = await startServer(
			mockDeps(page),
			config,
			async () => {},
		);

		try {
			const response = await sendCommand(config.socketPath, "reload");
			expect(response.ok).toBe(true);
		} finally {
			await shutdown();
		}
	});

	test("handles wait command with timeout", async () => {
		const config = testPaths();
		const page = mockPage();
		const { shutdown } = await startServer(
			mockDeps(page),
			config,
			async () => {},
		);

		try {
			const response = await sendCommand(config.socketPath, "wait", ["50"]);
			expect(response.ok).toBe(true);
		} finally {
			await shutdown();
		}
	});

	test("attr validates a missing target and accepts CSS at the daemon boundary", async () => {
		const config = testPaths();
		const locator = mock(() => ({
			count: async () => 1,
			evaluateAll: async () => [{ value: "btn" }],
		}));
		const { shutdown } = await startServer(
			mockDeps(mockPage({ locator })),
			config,
			async () => {},
		);
		try {
			expect(await sendCommand(config.socketPath, "attr", [])).toMatchObject({
				ok: false,
				code: "INVALID_ARGUMENTS",
			});
			expect(locator).not.toHaveBeenCalled();
			expect(
				await sendCommand(config.socketPath, "attr", [".btn", "class"]),
			).toMatchObject({ ok: true, data: "btn" });
			expect(locator).toHaveBeenCalledWith(".btn");
		} finally {
			await shutdown();
		}
	});

	test("handles assert command with missing args", async () => {
		const config = testPaths();
		const page = mockPage();
		const { shutdown } = await startServer(
			mockDeps(page),
			config,
			async () => {},
		);

		try {
			const response = await sendCommand(config.socketPath, "assert");
			expect(response.ok).toBe(false);
			if (!response.ok) {
				expect(response.error).toContain("Usage");
			}
		} finally {
			await shutdown();
		}
	});

	test("rejects run-code without inline code or a file", async () => {
		const config = testPaths();
		const page = mockPage();
		const { shutdown } = await startServer(
			mockDeps(page),
			config,
			async () => {},
		);

		try {
			const response = await sendCommand(config.socketPath, "run-code");
			expect(response.ok).toBe(false);
			if (!response.ok) {
				expect(response.error).toContain("--filename");
			}
		} finally {
			await shutdown();
		}
	});

	test("handles request with custom timeout", async () => {
		const config = testPaths();
		const page = mockPage();
		const { shutdown } = await startServer(
			mockDeps(page),
			config,
			async () => {},
		);

		try {
			// Send a command with a timeout field in the payload
			const response: Response = await new Promise((resolve, reject) => {
				let settled = false;
				const settle = (fn: () => void) => {
					if (!settled) {
						settled = true;
						fn();
					}
				};

				const client = connect(config.socketPath, () => {
					client.write(
						`${JSON.stringify({ command: "text", timeout: 30000 })}\n`,
					);
				});
				let buffer = "";
				client.on("data", (chunk) => {
					buffer += chunk.toString();
					const newlineIndex = buffer.indexOf("\n");
					if (newlineIndex === -1) return;
					const line = buffer.slice(0, newlineIndex).trim();
					client.end();
					settle(() => {
						try {
							resolve(JSON.parse(line));
						} catch {
							reject(new Error(`Failed to parse: ${buffer}`));
						}
					});
				});
				client.on("end", () => {
					if (!settled) {
						settle(() => reject(new Error(`Failed to parse: ${buffer}`)));
					}
				});
				client.on("error", (err) => {
					settle(() => reject(err));
				});
			});
			expect(response.ok).toBe(true);
		} finally {
			await shutdown();
		}
	});
});
