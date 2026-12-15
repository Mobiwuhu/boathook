import { expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { BrowserContext, Page } from "playwright";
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

test("a script with an invalid JSON result only fails its own flow step", async () => {
	await withSession(async (socketPath, dir) => {
		const file = join(dir, "invalid.ts");
		await Bun.write(file, "export default () => 42n;\n");
		const flow = join(dir, "check.json");
		await Bun.write(
			flow,
			JSON.stringify({
				steps: [
					{ command: "title" },
					{ command: "run", input: { file: file } },
					{ command: "page-eval", input: { expression: "({ count: 42n })" } },
					{ command: "title" },
				],
			}),
		);
		expect(
			await sendSocketRequest(socketPath, {
				cmd: "flow",
				args: ["run", flow, "--continue-on-error"],
				json: true,
			}),
		).toMatchObject({
			ok: false,
			report: {
				data: {
					steps: [
						{ response: { ok: true, data: "Fixture" } },
						{ response: { ok: false, code: "INVALID_COMMAND_RESULT" } },
						{ response: { ok: false, code: "INVALID_COMMAND_RESULT" } },
						{ response: { ok: true, data: "Fixture" } },
					],
				},
			},
		});
	});
});

test("plugin business data and attachments remain distinct in IPC receipts", async () => {
	await withSession(
		async (socketPath, dir) => {
			const businessData = { ok: true, data: "42" };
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
								run() { return { ok: true, data: "42" }; },
							}),
							command.page({ name: "value", summary: "Return a value with an attachment",
								async run() {
									const path = ${JSON.stringify(join(dir, "value.txt"))};
									await Bun.write(path, "42");
									return pluginResponse("42", [{ name: "Fixture", path, contentType: "text/plain" }]);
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
