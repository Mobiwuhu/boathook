import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Response } from "../../packages/core/src/ipc/protocol.ts";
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
		mainFrame: mock(() => ({})),
		url: mock(() => "https://example.com"),
		screenshot: mock(() => Promise.resolve(Buffer.from(""))),
		locator: mock(() => ({
			click: mock(() => Promise.resolve()),
			fill: mock(() => Promise.resolve()),
			ariaSnapshotJSON: mock(() =>
				Promise.resolve([{ role: "button", name: "Test" }]),
			),
		})),
		evaluate: mock(() => Promise.resolve(500)),
		close: mock(() => Promise.resolve()),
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

function sendCommand(
	socketPath: string,
	cmd: string,
	args: string[] = [],
): Promise<Response> {
	return sendSocketRequest<Response>(socketPath, { cmd, args });
}

beforeEach(() => {
	mkdirSync(TEST_DIR, { recursive: true });
});

afterEach(() => {
	rmSync(TEST_DIR, { recursive: true, force: true });
});

describe("integration: benchmark", () => {
	test("benchmark completes without error", async () => {
		const config = testPaths();
		const page = mockPage();
		const { shutdown } = await startServer(
			{ page, context: mockContext(), config: null },
			config,
			async () => {},
		);

		try {
			const response = await sendCommand(config.socketPath, "benchmark", [
				"--iterations",
				"2",
			]);
			expect(response.ok).toBe(true);
		} finally {
			await shutdown();
		}
	});

	test("benchmark output contains all expected operations", async () => {
		const config = testPaths();
		const page = mockPage();
		const { shutdown } = await startServer(
			{ page, context: mockContext(), config: null },
			config,
			async () => {},
		);

		try {
			const response = await sendCommand(config.socketPath, "benchmark", [
				"--iterations",
				"2",
			]);
			expect(response.ok).toBe(true);
			if (response.ok) {
				expect(response.data).toContain("goto (local)");
				expect(response.data).toContain("snapshot");
				expect(response.data).toContain("screenshot");
				expect(response.data).toContain("click");
				expect(response.data).toContain("fill");
			}
		} finally {
			await shutdown();
		}
	});

	test("switching request language on one session localizes only the text report", async () => {
		const config = testPaths();
		const { shutdown } = await startServer(
			{ page: mockPage(), context: mockContext(), config: null },
			config,
			async () => {},
		);

		try {
			for (const [language, label] of [
				["zh-CN", "goto（本地）"],
				["en", "goto (local)"],
			] as const) {
				const request = {
					cmd: "benchmark",
					args: ["--iterations", "1"],
					language,
				};
				expect(
					await sendSocketRequest(config.socketPath, request),
				).toMatchObject({
					ok: true,
					data: expect.stringContaining(label),
				});
				expect(
					await sendSocketRequest(config.socketPath, {
						...request,
						json: true,
					}),
				).toMatchObject({
					ok: true,
					format: "json",
					data: {
						iterations: 1,
						results: ["goto", "snapshot", "screenshot", "click", "fill"].map(
							(name) => ({ name }),
						),
						target: {
							metric: "p95",
							operator: "<",
							thresholdMs: 200,
							exclude: ["screenshot"],
						},
					},
				});
			}
		} finally {
			await shutdown();
		}
	});

	test("benchmark output contains p50, p95, p99", async () => {
		const config = testPaths();
		const page = mockPage();
		const { shutdown } = await startServer(
			{ page, context: mockContext(), config: null },
			config,
			async () => {},
		);

		try {
			const response = await sendCommand(config.socketPath, "benchmark", [
				"--iterations",
				"2",
			]);
			expect(response.ok).toBe(true);
			if (response.ok) {
				expect(response.data).toContain("p50:");
				expect(response.data).toContain("p95:");
				expect(response.data).toContain("p99:");
			}
		} finally {
			await shutdown();
		}
	});

	test("back navigates correctly after benchmark (issue #52)", async () => {
		const config = testPaths();
		const history: string[] = [];
		let currentIndex = -1;

		const cdpSession = {
			once() {},
			on() {},
			send: mock((method: string) => {
				if (method === "Page.getNavigationHistory") {
					return Promise.resolve({ currentIndex });
				}
				return Promise.resolve({});
			}),
			detach: mock(() => Promise.resolve()),
		};

		const tempPage = mockPage();
		const context = mockContext({
			newPage: mock(() => Promise.resolve(tempPage)),
			newCDPSession: mock(() => Promise.resolve(cdpSession)),
		});
		const page = mockPage({
			waitForLoadState: async () => {},
			goto: mock((url: string) => {
				// Trim history forward on new navigation (browser behaviour)
				history.splice(currentIndex + 1);
				history.push(url);
				currentIndex = history.length - 1;
				return Promise.resolve();
			}),
			goBack: mock(() => {
				if (currentIndex <= 0) return Promise.resolve(null);
				currentIndex--;
				return Promise.resolve({});
			}),
			title: mock(() => {
				const url = history[currentIndex] ?? "";
				return Promise.resolve(`Title: ${url}`);
			}),
			url: mock(() => history[currentIndex] ?? "about:blank"),
			context: mock(() => context),
		});

		const { shutdown } = await startServer(
			{ page, context, config: null },
			config,
			async () => {},
		);

		try {
			// Navigate to two pages
			for (const url of [
				"https://page1.example.com",
				"https://page2.example.com",
			]) {
				expect(
					await sendCommand(config.socketPath, "goto", [url]),
				).toMatchObject({
					ok: true,
					data: expect.stringContaining(url),
				});
			}

			// Run benchmark — should NOT affect main page's history
			const benchResult = await sendCommand(config.socketPath, "benchmark", [
				"--iterations",
				"1",
			]);
			expect(benchResult.ok).toBe(true);

			// Back should return to page1, not a data:text/html benchmark page
			const backResult = await sendCommand(config.socketPath, "back");
			expect(backResult.ok).toBe(true);
			if (backResult.ok) {
				expect(backResult.data).toContain("page1.example.com");
			}

			// Main page's goto should only have been called for the two user navigations
			expect(page.goto).toHaveBeenCalledTimes(2);
		} finally {
			await shutdown();
		}
	});

	test("a stalled benchmark releases its reservation even if its client stays connected", async () => {
		const config = testPaths();
		const blocked = Promise.withResolvers<void>();
		const { shutdown } = await startServer(
			{
				page: mockPage(),
				context: mockContext({
					newPage: async () => mockPage({ goto: () => blocked.promise }),
				}),
				config: null,
			},
			config,
			async () => {},
		);
		try {
			const response = await sendSocketRequest<Response>(config.socketPath, {
				cmd: "benchmark",
				args: ["--iterations", "1"],
				timeout: 150,
			});
			expect(response).toMatchObject({
				code: "COMMAND_OUTCOME_UNKNOWN",
				error: expect.stringContaining("150 ms"),
			});
			expect(await sendCommand(config.socketPath, "title")).toMatchObject({
				ok: true,
			});
		} finally {
			blocked.resolve();
			await shutdown();
		}
	});

	test("benchmark can use more than the short configured command timeout", async () => {
		const config = testPaths();
		const page = mockPage();
		// Set a very low config timeout — benchmark should not be affected
		const { shutdown } = await startServer(
			{
				page,
				context: mockContext(),
				config: { environments: {}, timeout: 1 },
			},
			config,
			async () => {},
		);

		try {
			const response = await sendCommand(config.socketPath, "benchmark", [
				"--iterations",
				"2",
			]);
			expect(response.ok).toBe(true);
		} finally {
			await shutdown();
		}
	});
});
