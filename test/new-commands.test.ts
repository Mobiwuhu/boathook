import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { ServerDeps } from "../packages/core/src/daemon/execute.ts";
import type { Response } from "../packages/core/src/ipc/protocol.ts";
import { startTestServer as startServer } from "./support/session-server.ts";
import {
	sendSocketRequest,
	socketTestDirectory,
} from "./support/socket-command.ts";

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
	return {
		goto: mock(() => Promise.resolve()),
		title: mock(() => Promise.resolve("Mock Title")),
		innerText: mock(() => Promise.resolve("Mock body text")),
		on: mock(() => {}),
		mainFrame: mock(() => mainFrameSentinel),
		url: mock(() => "https://example.com"),
		evaluate: mock(() => Promise.resolve({})),
		frames: mock(() => [
			{
				name: mock(() => ""),
				url: mock(() => "https://example.com"),
			},
		]),
		route: mock(() => Promise.resolve()),
		unroute: mock(() => Promise.resolve()),
		pdf: mock(() => Promise.resolve()),
		locator: mock(() => ({
			count: mock(() => Promise.resolve(5)),
			evaluate: mock(() => Promise.resolve("<div>HTML</div>")),
		})),
		...overrides,
	} as never;
}

function mockContext(overrides: Record<string, unknown> = {}) {
	return {
		storageState: mock(() => Promise.resolve({ cookies: [], origins: [] })),
		addCookies: mock(() => Promise.resolve()),
		newPage: mock(() => Promise.resolve(mockPage())),
		cookies: mock(() => Promise.resolve([])),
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
	timeoutMs = 5_000,
): Promise<Response> {
	return sendSocketRequest<Response>(socketPath, { cmd, args }, timeoutMs);
}

beforeEach(() => {
	mkdirSync(TEST_DIR, { recursive: true });
});

afterEach(() => {
	rmSync(TEST_DIR, { recursive: true, force: true });
});

describe("dialog command", () => {
	test("status returns no pending dialog", async () => {
		const config = testPaths();
		const page = mockPage();
		const { shutdown } = await startServer(
			mockDeps(page),
			config,
			async () => {},
		);
		try {
			const r = await sendCommand(config.socketPath, "dialog", ["status"]);
			expect(r.ok).toBe(true);
			if (r.ok) {
				expect(r.data).toContain("No pending dialog");
			}
		} finally {
			await shutdown();
		}
	});

	test("accept without pending dialog returns error", async () => {
		const config = testPaths();
		const page = mockPage();
		const { shutdown } = await startServer(
			mockDeps(page),
			config,
			async () => {},
		);
		try {
			const r = await sendCommand(config.socketPath, "dialog", ["accept"]);
			expect(r.ok).toBe(false);
			if (!r.ok) {
				expect(r.error).toContain("No pending dialog");
			}
		} finally {
			await shutdown();
		}
	});

	test("dismiss without pending dialog returns error", async () => {
		const config = testPaths();
		const page = mockPage();
		const { shutdown } = await startServer(
			mockDeps(page),
			config,
			async () => {},
		);
		try {
			const r = await sendCommand(config.socketPath, "dialog", ["dismiss"]);
			expect(r.ok).toBe(false);
			if (!r.ok) {
				expect(r.error).toContain("No pending dialog");
			}
		} finally {
			await shutdown();
		}
	});

	test("dialog status tracks auto-accept, auto-dismiss and disabling the policy", async () => {
		const config = testPaths();
		const { shutdown } = await startServer(
			mockDeps(mockPage()),
			config,
			async () => {},
		);
		try {
			for (const [action, mode, label] of [
				["auto-accept", "accept", "accept"],
				["auto-dismiss", "dismiss", "dismiss"],
				["auto-off", "none", "disabled"],
			] as const) {
				expect(
					await sendCommand(config.socketPath, "dialog", [action]),
				).toMatchObject({ ok: true, data: expect.stringContaining(label) });
				expect(
					await sendSocketRequest(config.socketPath, {
						cmd: "dialog",
						args: ["status"],
						json: true,
					}),
				).toMatchObject({ ok: true, data: { autoMode: mode } });
			}
		} finally {
			await shutdown();
		}
	});

	test("missing subcommand returns usage", async () => {
		const config = testPaths();
		const page = mockPage();
		const { shutdown } = await startServer(
			mockDeps(page),
			config,
			async () => {},
		);
		try {
			const r = await sendCommand(config.socketPath, "dialog");
			expect(r.ok).toBe(false);
			if (!r.ok) {
				expect(r.error).toContain("Usage");
			}
		} finally {
			await shutdown();
		}
	});
});

describe("frame command", () => {
	test("list shows available frames", async () => {
		const config = testPaths();
		const mainFrame = {
			name: mock(() => ""),
			url: mock(() => "https://example.com"),
		};
		const page = mockPage({
			frames: mock(() => [mainFrame]),
			mainFrame: mock(() => mainFrame),
		});
		const { shutdown } = await startServer(
			mockDeps(page),
			config,
			async () => {},
		);
		try {
			const r = await sendCommand(config.socketPath, "frame", ["list"]);
			expect(r.ok).toBe(true);
			if (r.ok) {
				expect(r.data).toContain("main");
				expect(r.data).toContain("example.com");
			}
		} finally {
			await shutdown();
		}
	});

	test("main returns main frame info", async () => {
		const config = testPaths();
		const mainFrame = {
			name: mock(() => ""),
			url: mock(() => "https://example.com/main"),
			isDetached: () => false,
		};
		const page = mockPage({
			mainFrame: mock(() => mainFrame),
			frames: () => [mainFrame],
		});
		const { shutdown } = await startServer(
			mockDeps(page),
			config,
			async () => {},
		);
		try {
			const r = await sendCommand(config.socketPath, "frame", ["main"]);
			expect(r.ok).toBe(true);
			if (r.ok) {
				expect(r.data).toContain("main frame");
				expect(r.data).toContain("example.com/main");
			}
		} finally {
			await shutdown();
		}
	});

	test("missing subcommand returns usage", async () => {
		const config = testPaths();
		const page = mockPage();
		const { shutdown } = await startServer(
			mockDeps(page),
			config,
			async () => {},
		);
		try {
			const r = await sendCommand(config.socketPath, "frame");
			expect(r.ok).toBe(false);
			if (!r.ok) {
				expect(r.error).toContain("Usage");
			}
		} finally {
			await shutdown();
		}
	});
});

describe("intercept command", () => {
	test("list with no rules shows empty", async () => {
		const config = testPaths();
		const page = mockPage();
		const { shutdown } = await startServer(
			mockDeps(page),
			config,
			async () => {},
		);
		try {
			const r = await sendCommand(config.socketPath, "intercept", ["list"]);
			expect(r.ok).toBe(true);
			if (r.ok) {
				expect(r.data).toContain("No intercept rules");
			}
		} finally {
			await shutdown();
		}
	});

	test("intercept clear removes registered rules from the same tab", async () => {
		const config = testPaths();
		const { shutdown } = await startServer(
			mockDeps(mockPage()),
			config,
			async () => {},
		);
		const intercept = (...args: string[]) =>
			sendCommand(config.socketPath, "intercept", args);
		const list = () =>
			sendSocketRequest(config.socketPath, {
				cmd: "intercept",
				args: ["list"],
				json: true,
			});
		try {
			const pattern = "**/api/*";
			const added = await intercept(
				"add",
				pattern,
				"--status",
				"200",
				"--body",
				'{"mock":true}',
			);
			expect(added).toMatchObject({
				ok: true,
				data: expect.stringContaining("Intercept added"),
			});
			if (added.ok) expect(added.data).toContain(pattern);
			expect(await intercept("add", "**/images/*", "--abort")).toMatchObject({
				ok: true,
			});
			expect(await list()).toMatchObject({
				ok: true,
				data: expect.arrayContaining([
					expect.objectContaining({ pattern }),
					expect.objectContaining({ pattern: "**/images/*" }),
				]),
			});
			expect(await intercept("clear")).toMatchObject({
				ok: true,
				data: expect.stringContaining("cleared"),
			});
			expect(await list()).toMatchObject({ ok: true, data: [] });
		} finally {
			await shutdown();
		}
	});

	test("missing subcommand returns usage", async () => {
		const config = testPaths();
		const page = mockPage();
		const { shutdown } = await startServer(
			mockDeps(page),
			config,
			async () => {},
		);
		try {
			const r = await sendCommand(config.socketPath, "intercept");
			expect(r.ok).toBe(false);
			if (!r.ok) {
				expect(r.error).toContain("Usage");
			}
		} finally {
			await shutdown();
		}
	});
});

describe("cookies command", () => {
	test("returns no cookies when empty", async () => {
		const config = testPaths();
		const page = mockPage();
		const ctx = mockContext({
			cookies: mock(() => Promise.resolve([])),
		});
		const { shutdown } = await startServer(
			mockDeps(page, { context: ctx }),
			config,
			async () => {},
		);
		try {
			const r = await sendCommand(config.socketPath, "cookies", ["get"]);
			expect(r.ok).toBe(true);
			if (r.ok) {
				expect(r.data).toContain("No cookies");
			}
		} finally {
			await shutdown();
		}
	});

	test("returns cookies when present", async () => {
		const config = testPaths();
		const page = mockPage();
		const ctx = mockContext({
			cookies: mock(() =>
				Promise.resolve([
					{
						name: "session",
						value: "abc123",
						domain: ".example.com",
						path: "/",
						secure: true,
						httpOnly: true,
					},
				]),
			),
		});
		const { shutdown } = await startServer(
			mockDeps(page, { context: ctx }),
			config,
			async () => {},
		);
		try {
			const r = await sendCommand(config.socketPath, "cookies", ["get"]);
			expect(r.ok).toBe(true);
			if (r.ok) {
				expect(r.data).toContain("session (domain=");
				expect(r.data).toContain("example.com");
			}
		} finally {
			await shutdown();
		}
	});

	test("filters by domain", async () => {
		const config = testPaths();
		const page = mockPage();
		const ctx = mockContext({
			cookies: mock(() =>
				Promise.resolve([
					{
						name: "a",
						value: "1",
						domain: ".foo.com",
						path: "/",
						secure: false,
						httpOnly: false,
					},
					{
						name: "b",
						value: "2",
						domain: ".bar.com",
						path: "/",
						secure: false,
						httpOnly: false,
					},
				]),
			),
		});
		const { shutdown } = await startServer(
			mockDeps(page, { context: ctx }),
			config,
			async () => {},
		);
		try {
			const r = await sendCommand(config.socketPath, "cookies", [
				"get",
				"--domain",
				"foo.com",
			]);
			expect(r.ok).toBe(true);
			if (r.ok) {
				expect(r.data).toContain("a (domain=");
				expect(r.data).not.toContain("b (domain=");
			}
		} finally {
			await shutdown();
		}
	});
});

describe("storage command", () => {
	test("missing subcommand returns usage", async () => {
		const config = testPaths();
		const page = mockPage();
		const { shutdown } = await startServer(
			mockDeps(page),
			config,
			async () => {},
		);
		try {
			const r = await sendCommand(config.socketPath, "storage");
			expect(r.ok).toBe(false);
			if (!r.ok) {
				expect(r.error).toContain("Usage");
			}
		} finally {
			await shutdown();
		}
	});

	test.each([
		"local",
		"session",
	])("%s get queries the requested storage area", async (type) => {
		const config = testPaths();
		const evaluate = mock(async (_fn: unknown, { area }: { area: string }) => ({
			kind: "entries",
			entries: [{ key: area === "localStorage" ? "token" : "sid" }],
		}));
		const { shutdown } = await startServer(
			mockDeps(mockPage({ evaluate })),
			config,
			async () => {},
		);
		try {
			const result = await sendCommand(config.socketPath, "storage", [
				type,
				"get",
			]);
			expect(result).toMatchObject({
				ok: true,
				data: expect.stringContaining(type === "local" ? '"token"' : '"sid"'),
			});
			expect(evaluate).toHaveBeenCalledWith(
				expect.any(Function),
				expect.objectContaining({ area: `${type}Storage` }),
			);
		} finally {
			await shutdown();
		}
	});

	test("empty storage returns message", async () => {
		const config = testPaths();
		const page = mockPage({
			evaluate: mock(() => Promise.resolve({ kind: "entries", entries: [] })),
		});
		const { shutdown } = await startServer(
			mockDeps(page),
			config,
			async () => {},
		);
		try {
			const r = await sendCommand(config.socketPath, "storage", [
				"local",
				"get",
			]);
			expect(r.ok).toBe(true);
			if (r.ok) {
				expect(r.data).toContain("No localStorage entries");
			}
		} finally {
			await shutdown();
		}
	});
});

describe("title command", () => {
	test("returns page title", async () => {
		const config = testPaths();
		const page = mockPage({
			title: mock(() => Promise.resolve("My Page")),
		});
		const { shutdown } = await startServer(
			mockDeps(page),
			config,
			async () => {},
		);
		try {
			const r = await sendCommand(config.socketPath, "title");
			expect(r.ok).toBe(true);
			if (r.ok) {
				expect(r.data).toBe("My Page");
			}
		} finally {
			await shutdown();
		}
	});
});

describe("html command", () => {
	test("returns full page HTML without args", async () => {
		const config = testPaths();
		const page = mockPage({
			evaluate: mock(() => Promise.resolve("<html><body>Hello</body></html>")),
		});
		const { shutdown } = await startServer(
			mockDeps(page),
			config,
			async () => {},
		);
		try {
			const r = await sendCommand(config.socketPath, "html");
			expect(r.ok).toBe(true);
			if (r.ok) {
				expect(r.data).toContain("<html>");
			}
		} finally {
			await shutdown();
		}
	});
});

describe("element-count command", () => {
	test("returns count for CSS selector", async () => {
		const config = testPaths();
		const page = mockPage({
			locator: mock(() => ({
				count: mock(() => Promise.resolve(3)),
			})),
		});
		const { shutdown } = await startServer(
			mockDeps(page),
			config,
			async () => {},
		);
		try {
			const r = await sendCommand(config.socketPath, "element-count", [
				".item",
			]);
			expect(r.ok).toBe(true);
			if (r.ok) {
				expect(r.data).toBe("3");
			}
		} finally {
			await shutdown();
		}
	});

	test("missing selector returns usage", async () => {
		const config = testPaths();
		const page = mockPage();
		const { shutdown } = await startServer(
			mockDeps(page),
			config,
			async () => {},
		);
		try {
			const r = await sendCommand(config.socketPath, "element-count");
			expect(r.ok).toBe(false);
			if (!r.ok) {
				expect(r.error).toContain("Usage");
			}
		} finally {
			await shutdown();
		}
	});
});

describe("download command", () => {
	test("missing selector and path return an argument error", async () => {
		const config = testPaths();
		const page = mockPage();
		const { shutdown } = await startServer(
			mockDeps(page),
			config,
			async () => {},
		);
		try {
			const r = await sendCommand(config.socketPath, "download");
			expect(r.ok).toBe(false);
			if (!r.ok) {
				expect(r.code).toBe("INVALID_ARGUMENTS");
			}
		} finally {
			await shutdown();
		}
	});
});

describe("pdf command", () => {
	test("exports page as PDF", async () => {
		const config = testPaths();
		const page = mockPage({
			pdf: mock(() => Promise.resolve()),
		});
		const { shutdown } = await startServer(
			mockDeps(page),
			config,
			async () => {},
		);
		try {
			const outPath = join(config.dir, "test.pdf");
			const r = await sendCommand(config.socketPath, "pdf", ["--out", outPath]);
			expect(r.ok).toBe(true);
			if (r.ok) {
				expect(r.data).toContain("PDF saved");
				expect(r.data).toContain(outPath);
			}
		} finally {
			await shutdown();
		}
	});
});
