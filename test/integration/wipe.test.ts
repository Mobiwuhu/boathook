import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
	type Response,
	shutdownCommand,
} from "../../packages/core/src/ipc/protocol.ts";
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
		evaluate: mock(() => Promise.resolve()),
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

describe("integration: wipe", () => {
	test("wipe returns success message", async () => {
		const config = testPaths();
		const page = mockPage();
		const ctx = mockContext();
		const clearWebStorage = mock(async () => {});
		const { shutdown } = await startServer(
			{ page, context: ctx, config: null },
			config,
			async () => {},
			{ clearWebStorage },
		);

		try {
			const response = await sendCommand(config.socketPath, "wipe");
			expect(response).toEqual({ ok: true, data: "Session wiped." });
			expect(clearWebStorage).toHaveBeenCalled();
		} finally {
			await shutdown();
		}
	});

	test("wipe clears cookies via context", async () => {
		const config = testPaths();
		const page = mockPage();
		const ctx = mockContext();
		const { shutdown } = await startServer(
			{ page, context: ctx, config: null },
			config,
			async () => {},
			{ clearWebStorage: async () => {} },
		);

		try {
			await sendCommand(config.socketPath, "wipe");
			expect(ctx.clearCookies).toHaveBeenCalled();
		} finally {
			await shutdown();
		}
	});

	test("wipe then console returns empty", async () => {
		const config = testPaths();
		const page = mockPage();
		const ctx = mockContext();
		const { shutdown } = await startServer(
			{ page, context: ctx, config: null },
			config,
			async () => {},
			{ clearWebStorage: async () => {} },
		);

		try {
			await sendCommand(config.socketPath, "wipe");
			const consoleResponse = await sendCommand(config.socketPath, "console");
			expect(consoleResponse).toEqual({
				ok: true,
				data: "No console messages.",
			});
		} finally {
			await shutdown();
		}
	});

	test("wipe then network returns empty", async () => {
		const config = testPaths();
		const page = mockPage();
		const ctx = mockContext();
		const { shutdown } = await startServer(
			{ page, context: ctx, config: null },
			config,
			async () => {},
			{ clearWebStorage: async () => {} },
		);

		try {
			await sendCommand(config.socketPath, "wipe");
			const networkResponse = await sendCommand(config.socketPath, "network", [
				"requests",
			]);
			expect(networkResponse).toEqual({
				ok: true,
				data: "No matching requests.",
			});
		} finally {
			await shutdown();
		}
	});

	test("wipe keeps a tab that failed to close in the list and checkpoint", async () => {
		const paths = testPaths();
		const first = mockPage({ url: () => "https://example.com/first" });
		const close = mock(async () => {});
		close.mockRejectedValueOnce(new Error("close failed"));
		const second = mockPage({
			url: () => "https://example.com/still-open",
			close,
		});
		const statePath = join(paths.dir, "tabs.json");
		const { shutdown } = await startServer(
			{
				page: first,
				context: mockContext({ newPage: async () => second }),
				config: null,
			},
			paths,
			async () => {},
			{ statePath, clearWebStorage: async () => {} },
		);

		try {
			expect(await sendCommand(paths.socketPath, "tab", ["new"])).toMatchObject(
				{
					ok: true,
				},
			);
			const wipe = await sendCommand(paths.socketPath, "wipe");
			expect(wipe).toMatchObject({
				ok: false,
				code: "WIPE_INCOMPLETE",
				error: expect.stringContaining("close failed"),
			});
			const listed = await sendSocketRequest<{ data: { tabId: string }[] }>(
				paths.socketPath,
				{
					cmd: "tab",
					args: ["list"],
					json: true,
				},
			);
			expect(listed).toMatchObject({
				ok: true,
				data: [
					{
						url: "https://example.com/first",
						active: true,
						tabId: expect.any(String),
					},
					{ url: "https://example.com/still-open", active: false },
				],
			});
			expect(
				await sendCommand(paths.socketPath, shutdownCommand),
			).toMatchObject({
				ok: true,
			});
			expect(await Bun.file(statePath).json()).toMatchObject({
				version: 2,
				activeTabId: listed.data[0].tabId,
				tabs: [
					{ url: "https://example.com/first" },
					{ url: "https://example.com/still-open" },
				],
			});
		} finally {
			await shutdown();
		}
	});

	test("flow with wipe step clears cookies and web storage end-to-end", async () => {
		const paths = testPaths();
		const page = mockPage();
		const ctx = mockContext();
		const clearWebStorage = mock(async () => {});
		const flow = join(paths.dir, "clean.json");
		await Bun.write(
			flow,
			JSON.stringify({
				steps: [
					{ command: "wipe" },
					{ command: "goto", input: { url: "https://example.com" } },
				],
			}),
		);
		const { shutdown } = await startServer(
			{ page, context: ctx, config: null },
			paths,
			async () => {},
			{ clearWebStorage },
		);

		try {
			const response = await sendCommand(paths.socketPath, "flow", [
				"run",
				flow,
			]);
			expect(response.ok).toBe(true);
			expect(ctx.clearCookies).toHaveBeenCalled();
			expect(clearWebStorage).toHaveBeenCalled();
			if (response.ok) {
				expect(response.data).toContain("2/2 steps completed");
				expect(response.data).toContain("wipe");
			}
		} finally {
			await shutdown();
		}
	});
});
