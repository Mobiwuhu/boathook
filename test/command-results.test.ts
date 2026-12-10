import { expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { PLUGIN_API_VERSION } from "@boathook/plugin-sdk";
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
					{ cmd: "title" },
					{ cmd: "run", args: [file] },
					{ cmd: "page-eval", args: ["({ count: 42n })"] },
					{ cmd: "title" },
				],
			}),
		);
		expect(
			await sendSocketRequest(socketPath, {
				cmd: "flow",
				args: [flow, "--continue-on-error"],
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

test("plugin responses keep text and structured values distinct through hooks and IPC", async () => {
	await withSession(
		async (socketPath, dir) => {
			const text = { ok: true, data: "42" };
			const value = {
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
			};
			expect(
				await sendSocketRequest(socketPath, { cmd: "fixture:text", args: [] }),
			).toEqual(text);
			expect(
				await sendSocketRequest(socketPath, { cmd: "fixture:value", args: [] }),
			).toEqual(value);
			expect((await import(join(dir, "fixture.ts"))).responses).toEqual([
				text,
				value,
			]);
		},
		async (dir) => {
			const entry = join(dir, "fixture.ts");
			await Bun.write(
				entry,
				`
				import { defineCommand } from ${JSON.stringify(import.meta.resolve("@boathook/plugin-sdk"))};
				export const responses: unknown[] = [];
				export default {
					name: "fixture", version: "1.0.0", apiVersion: ${PLUGIN_API_VERSION},
					hooks: { async afterCommand({ response }) { responses.push(response); } },
					commands: [
						{ name: "text", scope: "page", summary: "Return literal text",
							async handler() { return { ok: true, data: "42" }; },
						},
						defineCommand({ name: "value", scope: "page", summary: "Return a JSON string value",
							async run({ attach }) {
								const path = ${JSON.stringify(join(dir, "value.txt"))};
								await Bun.write(path, "42");
								attach({ name: "Fixture", path, contentType: "text/plain" });
								return "42";
							},
						}),
					],
				};
			`,
			);
			const config = await resolveConfig(
				{ plugins: [{ id: "fixture", entry }] },
				dir,
			);
			return createSessionPlugins(config, {}, async () => {});
		},
	);
});
