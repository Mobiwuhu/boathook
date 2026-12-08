import { expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { defineCommand } from "@boathook/plugin-sdk";
import type { BrowserContext, Page } from "playwright";
import { createEmptyRegistry } from "../packages/core/src/plugins/loader.ts";
import { startTestServer } from "./support/session-server.ts";
import {
	sendSocketRequest,
	socketTestDirectory,
} from "./support/socket-command.ts";

async function withSession(
	check: (socketPath: string, dir: string) => Promise<void>,
	registry = createEmptyRegistry(),
) {
	const dir = socketTestDirectory();
	const socketPath = join(dir, "socket");
	const page = {
		on() {},
		url: () => "about:blank",
		title: async () => "Fixture",
	} as unknown as Page;
	try {
		const { shutdown } = await startTestServer(
			{ page, context: {} as BrowserContext, config: null },
			{ socketPath, pidPath: join(dir, "pid"), idleTimeoutMs: 60_000 },
			async () => {},
			{ registry },
		);
		try {
			await check(socketPath, dir);
		} finally {
			await shutdown();
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

test("a script with an invalid JSON result only fails its own batch item", async () => {
	await withSession(async (socketPath, dir) => {
		const file = join(dir, "invalid.ts");
		await Bun.write(file, "export default () => 42n;\n");
		const batch = [
			{ cmd: "title", args: [] },
			{ cmd: "run", args: [file, ""] },
			{ cmd: "page-eval", args: ["({ count: 42n })"] },
			{ cmd: "title", args: [] },
		];
		expect(
			await sendSocketRequest(socketPath, { batch, continueOnError: true }),
		).toMatchObject({
			ok: true,
			batch: [
				{ cmd: "title", ok: true, data: "Fixture" },
				{ cmd: "run", ok: false, code: "INVALID_COMMAND_RESULT" },
				{ cmd: "page-eval", ok: false, code: "INVALID_COMMAND_RESULT" },
				{ cmd: "title", ok: true, data: "Fixture" },
			],
		});
	});
});

test("plugin responses keep text and structured values distinct through hooks and IPC", async () => {
	const registry = createEmptyRegistry();
	const responses: unknown[] = [];
	registry.hooks.afterCommand.push({
		plugin: "fixture",
		async hook({ response }) {
			responses.push(response);
		},
	});
	registry.commands.set("fixture:text", {
		plugin: "fixture",
		command: {
			name: "text",
			scope: "page",
			summary: "Return literal text",
			async handler() {
				return { ok: true, data: "42" };
			},
		},
	});
	registry.commands.set("fixture:value", {
		plugin: "fixture",
		command: defineCommand({
			name: "value",
			scope: "page",
			summary: "Return a JSON string value",
			run: () => "42",
		}),
	});
	await withSession(async (socketPath) => {
		const text = { ok: true, data: "42" };
		const value = { ok: true, format: "json", data: "42" };
		expect(
			await sendSocketRequest(socketPath, { cmd: "fixture:text", args: [] }),
		).toEqual(text);
		expect(
			await sendSocketRequest(socketPath, { cmd: "fixture:value", args: [] }),
		).toEqual(value);
		expect(responses).toEqual([text, value]);
	}, registry);
});
