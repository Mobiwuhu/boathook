import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import type { Page } from "playwright";
import type { CommandConfig } from "../packages/core/src/config/schema.ts";
import {
	type ServerDeps,
	startServer as startDaemon,
} from "../packages/core/src/daemon/execute.ts";
import type { SessionSocket } from "../packages/core/src/daemon/server.ts";
import type { Response } from "../packages/core/src/ipc/protocol.ts";
import {
	mockPageConnection,
	startTestServer as startServer,
} from "./support/session-server.ts";
import {
	sendSocketRequest,
	socketCall,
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

function mockPage(overrides: Record<string, unknown> = {}) {
	return {
		goto: mock(() => Promise.resolve()),
		title: mock(() => Promise.resolve("Mock Title")),
		innerText: mock(() => Promise.resolve("Mock body text")),
		bringToFront: mock(() => Promise.resolve()),
		close: mock(async () => {}),
		on: mock(() => {}),
		off: mock(() => {}),
		once: mock(() => {}),
		isClosed: () => false,
		mainFrame: mock(() => ({})),
		url: mock(() => "https://example.com"),
		...overrides,
	} as never;
}

function mockContext(overrides: Record<string, unknown> = {}) {
	return {
		newCDPSession: mockPageConnection,
		storageState: mock(() => Promise.resolve({ cookies: [], origins: [] })),
		addCookies: mock(() => Promise.resolve()),
		newPage: mock(() => Promise.resolve(mockPage())),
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
): Promise<Response> {
	return new Promise((resolve, reject) => {
		const client = connect(socketPath, () => {
			client.write(`${JSON.stringify(socketCall({ cmd, args }))}\n`);
		});

		let buffer = "";
		client.on("data", (chunk) => {
			buffer += chunk.toString();
			const newlineIndex = buffer.indexOf("\n");
			if (newlineIndex === -1) return;
			const line = buffer.slice(0, newlineIndex).trim();
			client.end();
			resolve(JSON.parse(line));
		});
		client.on("error", reject);
	});
}

const BASE_CONFIG: CommandConfig = {
	environments: {
		staging: {
			loginUrl: "https://example.com/login",
			userEnvVar: "STAGING_USER",
			passEnvVar: "STAGING_PASS",
			successCondition: { urlContains: "/dashboard" },
		},
	},
};

beforeEach(() => {
	mkdirSync(TEST_DIR, { recursive: true });
});

afterEach(() => {
	rmSync(TEST_DIR, { recursive: true, force: true });
});

describe("daemon flow init", () => {
	test("accepts --force for flow init and writes the template file", async () => {
		const config = testPaths();
		const projectDir = join(config.dir, "project");
		mkdirSync(projectDir, { recursive: true });
		const page = mockPage();
		const { shutdown } = await startServer(
			mockDeps(page, {
				config: { ...BASE_CONFIG, projectDir },
			}),
			config,
			async () => {},
		);

		try {
			const response = await sendCommand(config.socketPath, "flow", [
				"init",
				"smoke",
				"release-smoke",
				"--force",
			]);
			expect(response.ok).toBe(true);
			expect(existsSync(join(projectDir, "flows", "release-smoke.json"))).toBe(
				true,
			);
		} finally {
			await shutdown();
		}
	});
});

test("flow deadline keeps the queue occupied until the timed-out step settles", async () => {
	const paths = testPaths();
	const flow = join(paths.dir, "deadline.json");
	await Bun.write(
		flow,
		JSON.stringify({ steps: [{ command: "title" }, { command: "title" }] }),
	);
	const released = Promise.withResolvers<void>();
	const title = mock(async () => {
		await released.promise;
		return "Title";
	});
	const page = mockPage({ title });
	const { shutdown } = await startServer(mockDeps(page), paths, async () => {});
	try {
		const timedOut = await sendSocketRequest(paths.socketPath, {
			cmd: "flow",
			args: ["run", flow, "--continue-on-error"],
			// Allow the socket request to enter the blocked step under parallel CI load.
			timeout: 500,
		});
		expect(title).toHaveBeenCalledTimes(1);
		expect(timedOut).toMatchObject({
			ok: false,
			code: "COMMAND_OUTCOME_UNKNOWN",
		});
		const queued = await sendSocketRequest(paths.socketPath, {
			cmd: "url",
			args: [],
			queueTimeout: 40,
		});
		expect(queued).toMatchObject({ ok: false, code: "COMMAND_NOT_STARTED" });
		released.resolve();
		expect(await sendCommand(paths.socketPath, "url")).toMatchObject({
			ok: true,
		});
		expect(title).toHaveBeenCalledTimes(1);
	} finally {
		released.resolve();
		await shutdown();
	}
});

test("Flow owns selection until it finishes and queued commands bind afterwards", async () => {
	const paths = testPaths();
	const flow = join(paths.dir, "selection.json");
	await Bun.write(
		flow,
		JSON.stringify({
			steps: [
				{ command: "tab switch", tab: "second" },
				{ command: "eval", input: { expression: "wait" } },
				{ command: "tab switch", tab: "first" },
			],
		}),
	);
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const first = mockPage({ title: async () => "First tab" });
	const second = mockPage({
		title: async () => "Second tab",
		async evaluate() {
			entered.resolve();
			await release.promise;
			return "released";
		},
	});
	const context = mockContext({ pages: () => [first, second] });
	const { shutdown } = await startServer(
		mockDeps(first, { context }),
		paths,
		async () => {},
	);
	const send = (request: Record<string, unknown>) =>
		sendSocketRequest<Response>(paths.socketPath, request);
	const listed = await sendSocketRequest<{ data: { tabId: string }[] }>(
		paths.socketPath,
		{ cmd: "tab", args: ["list"], json: true },
	);
	for (const [i, name] of ["first", "second"].entries())
		expect(
			await send({
				cmd: "tab",
				args: ["rename", name],
				tab: listed.data[i]?.tabId,
			}),
		).toMatchObject({ ok: true });
	const running = send({ cmd: "flow", args: ["run", flow] });
	await entered.promise;
	const waiting = send({ cmd: "title", args: [] });
	try {
		const attempts = await Promise.all([
			send({ cmd: "tab", args: ["switch"], tab: "first", queueTimeout: 40 }),
			send({ cmd: "dialog", args: ["auto-accept"], queueTimeout: 40 }),
		]);
		for (const receipt of attempts)
			expect(receipt).toMatchObject({ ok: false, code: "COMMAND_NOT_STARTED" });
		expect(await send({ cmd: "dialog", args: ["status"] })).toMatchObject({
			ok: true,
			data: "No pending dialog. Auto-mode: none",
		});
		release.resolve();
		expect(await running).toMatchObject({ ok: true });
		expect(await waiting).toMatchObject({ ok: true, data: "First tab" });
	} finally {
		release.resolve();
		await Promise.allSettled([running, waiting]);
		await shutdown();
	}
});

function pageEvents(overrides: Record<string, unknown> = {}) {
	const events = new EventEmitter();
	return {
		close: () => events.emit("close"),
		page: mockPage({
			on: events.on.bind(events),
			once: events.once.bind(events),
			...overrides,
		}),
		open: (
			message: string,
			{
				accept,
				dismiss,
			}: {
				accept?: (text?: string) => Promise<void>;
				dismiss?: () => Promise<void>;
			},
		) =>
			events.emit("dialog", {
				message: () => message,
				type: () => "prompt",
				accept,
				dismiss,
			}),
	};
}

test("a tab can answer its idle dialog without releasing another tab's Flow", async () => {
	const paths = testPaths();
	const flow = join(paths.dir, "prompt.json");
	await Bun.write(
		flow,
		JSON.stringify({
			steps: [{ command: "eval", input: { expression: "prompt" } }],
		}),
	);
	const opened = Promise.withResolvers<void>();
	const written = Promise.withResolvers<string | undefined>();
	const finishReply = Promise.withResolvers<void>();
	const left = pageEvents({
		async evaluate() {
			left.open("Flow prompt", {
				async accept(text) {
					written.resolve(text);
					await finishReply.promise;
				},
			});
			opened.resolve();
			return written.promise;
		},
	});
	const right = pageEvents();
	const { shutdown } = await startServer(
		mockDeps(left.page, {
			context: mockContext({ newPage: async () => right.page }),
		}),
		paths,
		async () => {},
	);
	const send = (request: Record<string, unknown>) =>
		sendSocketRequest<Response>(paths.socketPath, request);
	const rightAnswer = mock(async () => {});
	const requests: Promise<Response>[] = [];
	try {
		expect(await send({ cmd: "tab", args: ["rename", "left"] })).toMatchObject({
			ok: true,
		});
		expect(
			await send({ cmd: "tab", args: ["new", "--name", "right"] }),
		).toMatchObject({
			ok: true,
		});
		right.open("Idle prompt", { accept: rightAnswer });
		const running = send({ cmd: "flow", args: ["run", flow], tab: "left" });
		requests.push(running);
		await opened.promise;
		expect(await running).toMatchObject({
			ok: true,
			data: expect.stringContaining("Waiting for prompt dialog"),
		});
		expect(
			await send({ cmd: "dialog", args: ["status"], tab: "left" }),
		).toMatchObject({
			ok: true,
			data: 'Pending prompt dialog: "Flow prompt"',
		});
		expect(
			await send({
				cmd: "dialog",
				args: ["accept"],
				tab: "right",
				queueTimeout: 40,
			}),
		).toMatchObject({
			ok: true,
			data: 'Dialog accepted: "Idle prompt"',
		});
		expect(rightAnswer).toHaveBeenCalledTimes(1);
		expect(
			await send({ cmd: "dialog", args: ["status"], tab: "left" }),
		).toMatchObject({
			data: 'Pending prompt dialog: "Flow prompt"',
		});
		const reply = send({
			cmd: "dialog",
			args: ["accept", "answer"],
			tab: "left",
		});
		requests.push(reply);
		expect(await written.promise).toBe("answer");
		expect(
			await send({ cmd: "dialog", args: ["accept"], tab: "left" }),
		).toMatchObject({
			ok: false,
			error: "No pending dialog.",
		});
		expect(
			await send({ cmd: "title", args: [], queueTimeout: 40 }),
		).toMatchObject({
			ok: false,
			code: "COMMAND_NOT_STARTED",
		});
		finishReply.resolve();
		expect(await reply).toMatchObject({
			ok: true,
			data: expect.stringContaining("completed"),
		});
		expect(
			await send({ cmd: "dialog", args: ["accept"], tab: "right" }),
		).toMatchObject({ ok: false, error: "No pending dialog." });
		expect(rightAnswer).toHaveBeenCalledTimes(1);
	} finally {
		written.resolve(undefined);
		finishReply.resolve();
		await Promise.allSettled(requests);
		await shutdown();
	}
});

test("closing a page clears its dialog and reports an unknown outcome without replay", async () => {
	const paths = testPaths();
	const released = Promise.withResolvers<void>();
	let attempts = 0;
	const host = pageEvents({
		async evaluate() {
			attempts++;
			host.open("Closed page", {});
			await released.promise;
			throw new Error("Page closed");
		},
	});
	const { shutdown } = await startServer(
		mockDeps(host.page),
		paths,
		async () => {},
	);
	const send = (cmd: string, args: string[]) =>
		sendSocketRequest<Response>(paths.socketPath, { cmd, args, json: true });
	try {
		const waiting = await send("eval", ["prompt"]);
		if (!waiting.ok || waiting.format !== "json")
			throw new Error("Missing wait");
		const { actionId } = waiting.data as { actionId: string };
		expect(actionId).toBeTruthy();
		host.close();
		released.resolve();
		expect(await send("tab", ["new"])).toMatchObject({ ok: true });
		expect(
			await send("dialog", ["status", "--action-id", actionId]),
		).toMatchObject({
			ok: true,
			data: { status: "unknown", code: "COMMAND_OUTCOME_UNKNOWN" },
		});
		expect(attempts).toBe(1);
	} finally {
		released.resolve();
		await shutdown();
	}
});

test("a timed-out Flow dismisses its dialog and waits for browser cleanup", async () => {
	const paths = testPaths();
	const flow = join(paths.dir, "abandoned-prompt.json");
	await Bun.write(
		flow,
		JSON.stringify({
			steps: [
				{ command: "eval", input: { expression: "prompt" } },
				{ command: "title" },
			],
		}),
	);
	const dismissed = Promise.withResolvers<void>();
	const cleanup = Promise.withResolvers<void>();
	const title = mock(async () => "Ready");
	const { page, open } = pageEvents({
		title,
		async evaluate() {
			open("Prompt before timeout", {
				async dismiss() {
					dismissed.resolve();
					await cleanup.promise;
				},
			});
			await dismissed.promise;
			return "dismissed";
		},
	});
	const { shutdown } = await startServer(mockDeps(page), paths, async () => {});
	const send = (request: Record<string, unknown>) =>
		sendSocketRequest<Response>(paths.socketPath, request);
	try {
		const waiting = await send({
			cmd: "flow",
			args: ["run", flow],
			// Include cold Flow loading in the budget. The pending prompt itself
			// cannot settle until the daemon enforces this deadline.
			timeout: 1_000,
			json: true,
		});
		expect(waiting).toMatchObject({
			ok: true,
			data: { waitingForDialog: true, type: "prompt" },
		});
		if (!waiting.ok || waiting.format !== "json")
			throw new Error("Missing handoff");
		const { actionId } = waiting.data as { actionId: string };
		await dismissed.promise;
		expect(
			await send({
				cmd: "dialog",
				args: ["status", "--action-id", actionId],
				json: true,
			}),
		).toMatchObject({
			ok: true,
			data: { actionId, status: "unknown", code: "COMMAND_OUTCOME_UNKNOWN" },
		});
		expect(
			await send({ cmd: "title", args: [], queueTimeout: 40 }),
		).toMatchObject({
			ok: false,
			code: "COMMAND_NOT_STARTED",
		});
		expect(title).not.toHaveBeenCalled();
		cleanup.resolve();
		expect(await send({ cmd: "title", args: [] })).toMatchObject({
			ok: true,
			data: "Ready",
		});
		expect(title).toHaveBeenCalledTimes(1);
		expect(await send({ cmd: "dialog", args: ["status"] })).toMatchObject({
			ok: true,
			data: "No pending dialog. Auto-mode: none",
		});
	} finally {
		dismissed.resolve();
		cleanup.resolve();
		await shutdown();
	}
});

test.each([
	{
		action: "renames a tab",
		steps: [{ command: "tab rename", input: { name: "chat" } }],
		name: "chat",
		queued: { ok: true, data: "Original" },
		current: "Original",
	},
	{
		action: "closes and reopens a same-named tab",
		steps: [
			{ command: "tab close" },
			{ command: "tab new", input: { name: "codem" } },
		],
		name: "codem",
		queued: { ok: false, code: "TAB_GONE" },
		current: "Replacement",
	},
])("keeps the submitted tab identity when a Flow $action", async ({
	steps,
	name,
	queued,
	current,
}) => {
	const paths = testPaths();
	const flow = join(paths.dir, "rename.json");
	await Bun.write(
		flow,
		JSON.stringify({
			steps: [{ command: "eval", input: { expression: "wait" } }, ...steps],
		}),
	);
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const original = mockPage({
		title: async () => "Original",
		async evaluate() {
			entered.resolve();
			await release.promise;
			return "released";
		},
	}) as Page;
	const replacement = mockPage({ title: async () => "Replacement" }) as Page;
	const context = mockContext({
		pages: () => [original],
		on() {},
		newPage: async () => replacement,
	});
	for (const page of [original, replacement]) page.context = () => context;

	type Receive = Parameters<SessionSocket["serve"]>[0];
	let receive: Receive | undefined;
	const { shutdown } = await startDaemon(
		mockDeps(original as never, { context }),
		{
			socket: {
				serve: (handler) => {
					receive = handler;
				},
				close() {},
			},
			instance: {
				id: "fixture",
				pid: process.pid,
				socketPath: paths.socketPath,
			},
			async release() {},
			idleTimeoutMs: 60_000,
		},
		async () => {},
	);
	const submit = (request: Record<string, unknown>): Promise<Response> => {
		if (!receive) throw new Error("Daemon did not install a request handler");
		const reply = Promise.withResolvers<Response>();
		const complete = (line: string) => reply.resolve(JSON.parse(line));
		void receive(JSON.stringify(socketCall(request)), {
			closed: new AbortController().signal,
			isOpen: () => true,
			async send(line) {
				complete(line);
			},
			end: complete,
		}).catch(reply.reject);
		return reply.promise;
	};
	const requests: Promise<Response>[] = [];
	try {
		expect(
			await submit({ cmd: "tab", args: ["rename", "codem"] }),
		).toMatchObject({ ok: true });
		const running = submit({ cmd: "flow", args: ["run", flow] });
		requests.push(running);
		await Promise.race([
			entered.promise,
			running.then((result) => {
				throw new Error(
					`Flow exited before its gate: ${JSON.stringify(result)}`,
				);
			}),
		]);
		const pending = submit({ cmd: "title", args: [], tab: "codem" });
		requests.push(pending);
		release.resolve();
		expect(await running).toMatchObject({ ok: true });
		expect(await pending).toMatchObject(queued);
		expect(await submit({ cmd: "title", args: [], tab: name })).toMatchObject({
			ok: true,
			data: current,
		});
	} finally {
		release.resolve();
		await Promise.allSettled(requests);
		await shutdown();
	}
});
