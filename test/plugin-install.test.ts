import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineCommand, definePlugin } from "@boathook/plugin-sdk";
import { describePlugin } from "@boathook/plugin-sdk/manifest";
import { z } from "incur";
import {
	installedPlugins,
	pluginDirectory,
	recordInstalledPlugin,
} from "../packages/core/src/plugins/catalog.ts";

test("an installed plugin ID can only be updated from its package source", async () => {
	const root = await mkdtemp(join(tmpdir(), "boathook-plugin-install-"));
	const previous = process.env.BOATHOOK_STATE_DIR;
	process.env.BOATHOOK_STATE_DIR = root;
	async function fixture({
		name = "@team/headers",
		id = "team.headers",
		version = "1.0.0",
		registry = "https://registry.example/registry/",
	} = {}) {
		const packages = join(pluginDirectory(), "packages");
		await mkdir(packages, { recursive: true });
		const directory = await mkdtemp(join(packages, "pkg-"));
		const source = `${name}@${version}`;
		const entry = join(directory, "index.js");
		await Bun.write(
			join(directory, "package.json"),
			JSON.stringify({ dependencies: { [name]: version } }),
		);
		await Bun.write(
			join(directory, "bun.lock"),
			JSON.stringify({
				packages: {
					[name]: [source, `${registry}${name}/-/headers-${version}.tgz`],
				},
			}),
		);
		return { id, source, entry, version, commands: [] };
	}
	try {
		const initial = await fixture();
		await recordInstalledPlugin(initial);
		await expect(
			recordInstalledPlugin(await fixture({ name: "@other/headers" })),
		).rejects.toMatchObject({ code: "PLUGIN_ID_CONFLICT" });
		await expect(
			recordInstalledPlugin(
				await fixture({ registry: "https://registry.example/other/" }),
			),
		).rejects.toMatchObject({ code: "PLUGIN_ID_CONFLICT" });
		expect((await installedPlugins()).get(initial.id)).toEqual(initial);
		const update = await fixture({ version: "1.1.0" });
		await recordInstalledPlugin(update);
		const other = await fixture({
			id: "other.headers",
			name: "@other/headers",
		});
		await recordInstalledPlugin(other);
		expect(await installedPlugins()).toEqual(
			new Map([
				[update.id, update],
				[other.id, other],
			]),
		);
	} finally {
		if (previous === undefined) delete process.env.BOATHOOK_STATE_DIR;
		else process.env.BOATHOOK_STATE_DIR = previous;
		await rm(root, { recursive: true });
	}
});

test("plugin manifests describe the input accepted by the command, including scope", () => {
	const manifest = describePlugin(
		definePlugin({
			name: "sample.report",
			version: "1.0.0",
			commands: [
				defineCommand({
					name: "report",
					summary: "Read a report",
					scope: "session",
					args: z.object({
						limit: z.string().regex(/^\d+$/).transform(Number),
					}),
					run: ({ input }) => input.args.limit,
				}),
			],
		}),
	);
	expect(manifest.commands[0]).toMatchObject({
		scope: "session",
		usage: "boathook --session NAME plugin sample.report report <limit>",
		args: { properties: { limit: { type: "string", pattern: "^\\d+$" } } },
	});
});
