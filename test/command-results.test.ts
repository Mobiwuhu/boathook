import { expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { BrowserContext, Page } from "playwright";
import { handleRunCode } from "../packages/core/src/commands/run-code.ts";
import { resolveConfig } from "../packages/core/src/config/session.ts";
import {
	createSessionPlugins,
	type SessionPluginHost,
} from "../packages/core/src/plugins/host.ts";
import { startTestServer } from "./support/session-server.ts";
import {
	sendSocketRequest,
	socketTestDirectory,
} from "./support/socket-command.ts";

async function withSession(
	check: (socketPath: string, dir: string) => Promise<void>,
	loadPlugins?: (dir: string) => Promise<SessionPluginHost>,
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
			{ socketPath, idleTimeoutMs: 60_000 },
			async () => {},
			{ plugins: await loadPlugins?.(dir) },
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

test("both run-code sources reject non-JSON results before crossing the channel", async () => {
	const dir = socketTestDirectory();
	const file = join(dir, "invalid.ts");
	try {
		await Bun.write(file, "export default () => 42n;");
		const expected = { ok: false, code: "INVALID_COMMAND_RESULT" };
		const page = { context: () => ({}) } as Page;
		const signal = new AbortController().signal;
		expect(
			await handleRunCode(
				page,
				{ filename: file, args: [], input: null },
				signal,
			),
		).toMatchObject(expected);
		expect(
			await handleRunCode(
				page,
				{ code: "({ count: 42n })", args: [], input: null },
				signal,
			),
		).toMatchObject(expected);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("plugin business data and attachments remain distinct in IPC receipts", async () => {
	const businessData = {
		ok: true,
		data: "42",
		kind: "action",
		action: { status: "completed" },
		result: false,
	};
	await withSession(
		async (socketPath, dir) => {
			expect(
				await sendSocketRequest(socketPath, { cmd: "fixture:data", args: [] }),
			).toEqual({ ok: true, format: "json", data: businessData });
			expect(
				await sendSocketRequest(socketPath, { cmd: "fixture:value", args: [] }),
			).toEqual({
				ok: true,
				format: "json",
				data: "42",
				attachments: [
					{
						name: "Fixture",
						path: join(dir, "value.txt"),
						contentType: "text/plain",
					},
				],
			});
		},
		async (dir) => {
			const entry = join(dir, "fixture.ts");
			await Bun.write(
				entry,
				`
				import { definePlugin, pluginResponse } from ${JSON.stringify(import.meta.resolve("@boathook/plugin-sdk"))};
				export default definePlugin({
					name: "fixture", version: "1.0.0",
					create({ command }) {
						return { commands: [
							command.page({ name: "data", summary: "Return business data",
								run() { return ${JSON.stringify(businessData)}; },
							}),
							command.page({ name: "value", summary: "Return a value with an attachment",
								async run() {
									const path = ${JSON.stringify(join(dir, "value.txt"))};
									await Bun.write(path, "42");
									const value = pluginResponse("42", [{ name: "Fixture", path, contentType: "text/plain" }]);
									return Object.assign(value, { kind: "waitingForDialog" });
								},
							}),
						] };
					},
				});
			`,
			);
			const config = await resolveConfig(
				{ plugins: [{ id: "fixture", entry }] },
				dir,
			);
			return createSessionPlugins(config, async () => {});
		},
	);
});
