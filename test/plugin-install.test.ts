import { expect, test } from "bun:test";
import { cp, lstat, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { definePlugin, PLUGIN_API_VERSION } from "@boathook/plugin-sdk";
import { describePlugin } from "@boathook/plugin-sdk/manifest";
import { z } from "zod";
import {
	resolveConfig,
	type SessionConfig,
} from "../packages/core/src/config/session.ts";
import {
	installedPlugins,
	pluginDirectory,
	readPackagedPluginManifest,
	withPluginCatalogLock,
	writeInstalledPlugin,
} from "../packages/core/src/plugins/catalog.ts";
import { loadProductPlugin } from "../packages/core/src/plugins/modules.ts";
import { collectUnusedPluginPackages } from "../packages/core/src/plugins/retention.ts";
import { withTimeout } from "../packages/core/src/runtime/timeout.ts";
import { withPathLock } from "../packages/core/src/session/lock.ts";
import {
	prepareSessionDirectories,
	sessionPaths,
} from "../packages/core/src/session/paths.ts";
import { withPendingPluginReferences } from "../packages/core/src/session/plugin-references.ts";
import {
	removeSession,
	setSessionPluginEnabled,
	stopSession,
} from "../packages/core/src/session/supervisor.ts";
import { writeRecord } from "../packages/core/src/storage/files.ts";
import { seedEndpoint, seedSession } from "./support/records.ts";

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
		return {
			id,
			source,
			entry,
			version,
			apiVersion: PLUGIN_API_VERSION,
			commands: [],
		};
	}
	const recordInstalledPlugin = (plugin: Awaited<ReturnType<typeof fixture>>) =>
		withPluginCatalogLock(() => writeInstalledPlugin(plugin));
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

async function withPackageFixture(run: (source: string) => Promise<void>) {
	const root = await mkdtemp(join(tmpdir(), "boathook-plugin-package-"));
	const previous = process.env.BOATHOOK_STATE_DIR;
	process.env.BOATHOOK_STATE_DIR = join(root, "state");
	try {
		const source = join(root, "package");
		await mkdir(source);
		await writeRecord(join(source, "package.json"), {
			name: "sample-boathook-plugin",
			version: "1.0.0",
			type: "module",
			exports: "./index.js",
		});
		await run(source);
	} finally {
		if (previous === undefined) delete process.env.BOATHOOK_STATE_DIR;
		else process.env.BOATHOOK_STATE_DIR = previous;
		await rm(root, { recursive: true, force: true });
	}
}

test("locking an unused plugin catalog creates no directory and rejects a linked catalog", async () => {
	await withPackageFixture(async (source) => {
		await withPluginCatalogLock(async () => {});
		await expect(lstat(pluginDirectory())).rejects.toMatchObject({
			code: "ENOENT",
		});
		await symlink(source, pluginDirectory(), "dir");
		let entered = false;
		await expect(
			withPluginCatalogLock(async () => {
				entered = true;
			}),
		).rejects.toThrow();
		expect(entered).toBe(false);
	});
});

// The compiled installer smoke test covers packaging, replacement and automatic
// collection. Exercise reference lifetimes here from a published on-disk slot.
async function publishFixture(source: string) {
	const name = "sample-boathook-plugin";
	const packages = join(pluginDirectory(), "packages");
	await mkdir(packages, { recursive: true });
	const slot = await mkdtemp(join(packages, "pkg-"));
	await cp(source, join(slot, "node_modules", name), { recursive: true });
	await writeRecord(join(slot, "package.json"), {
		dependencies: { [name]: "1.0.0" },
	});
	await writeRecord(join(slot, "bun.lock"), {
		packages: { [name]: [`${name}@1.0.0`] },
	});
	const manifest = await readPackagedPluginManifest(slot, name);
	if (!manifest) throw Error("Missing plugin fixture manifest");
	const plugin = { ...manifest, source, entry: Bun.resolveSync(name, slot) };
	await withPluginCatalogLock(() => writeInstalledPlugin(plugin));
	await collectUnusedPluginPackages();
	return plugin;
}

async function saveStoppedSession(name: string, config?: SessionConfig) {
	const paths = sessionPaths(name);
	prepareSessionDirectories(paths);
	seedSession(paths.dir, {
		name,
		config: config ?? (await resolveConfig({ plugins: [] })),
	});
	return paths;
}

test("stopping a session does not wait for the plugin catalog lock", async () => {
	await withPackageFixture(async () => {
		await saveStoppedSession("stopping");

		let stopping: ReturnType<typeof stopSession> | undefined;
		try {
			await withPluginCatalogLock(async () => {
				const result = stopSession("stopping");
				stopping = result;
				expect(await withTimeout(() => result, 1_000)).toMatchObject({
					name: "stopping",
					state: "stopped",
				});
			});
		} finally {
			await stopping;
		}
	});
});

test("collection removes only unused published packages", async () => {
	await withPackageFixture(async (source) => {
		const definition = {
			name: "sample.fixture",
			version: "1.0.0",
			apiVersion: PLUGIN_API_VERSION,
		};
		await Bun.write(
			join(source, "index.js"),
			`await globalThis.boathookPluginImportGate?.();
		export default { ...${JSON.stringify(definition)}, create: () => ({}) };`,
		);
		await writeRecord(join(source, "boathook.plugin.json"), {
			id: definition.name,
			version: definition.version,
			apiVersion: definition.apiVersion,
			commands: [],
		});
		const first = await publishFixture(source);
		const unrelated = await saveStoppedSession("unrelated");
		const second = await withPathLock(unrelated.lockPath, () =>
			publishFixture(source),
		);
		expect(await Bun.file(first.entry).exists()).toBe(false);
		expect(await Bun.file(second.entry).exists()).toBe(true);

		const unowned = await mkdtemp(join(pluginDirectory(), "packages", "pkg-"));
		const stage = await mkdtemp(join(pluginDirectory(), "packages", ".stage-"));
		await Bun.write(join(unowned, "keep"), "unknown");
		await Bun.write(join(stage, "keep"), "staged");
		await saveStoppedSession("pinned");
		const imported = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const globals = globalThis as typeof globalThis & {
			boathookPluginImportGate?: () => Promise<void>;
		};
		globals.boathookPluginImportGate = () => {
			imported.resolve();
			return resume.promise;
		};
		const enable = setSessionPluginEnabled("pinned", definition.name, true);
		let third: Awaited<ReturnType<typeof publishFixture>>;
		try {
			await withTimeout(() => Promise.race([imported.promise, enable]), 1_000);
			third = await publishFixture(source);
			expect(await Bun.file(second.entry).exists()).toBe(true);
		} finally {
			resume.resolve();
			delete globals.boathookPluginImportGate;
			await enable;
		}
		await setSessionPluginEnabled("pinned", definition.name, false);
		await collectUnusedPluginPackages();
		expect((await loadProductPlugin(second.entry)).plugin).toMatchObject(
			definition,
		);
		expect(await Bun.file(third.entry).exists()).toBe(true);
		await removeSession("pinned");
		expect(await Bun.file(second.entry).exists()).toBe(false);
		expect(await Bun.file(third.entry).exists()).toBe(true);
		expect(await Bun.file(join(unowned, "keep")).exists()).toBe(true);
		expect(await Bun.file(join(stage, "keep")).exists()).toBe(true);
	});
});

test("an unpublished daemon retains its selected package after the supervisor releases it", async () => {
	await withPackageFixture(async (source) => {
		const id = "sample.fixture";
		await Bun.write(join(source, "index.js"), "export default {};");
		await writeRecord(join(source, "boathook.plugin.json"), {
			id,
			version: "1.0.0",
			apiVersion: PLUGIN_API_VERSION,
			commands: [],
		});
		const first = await publishFixture(source);
		const paths = sessionPaths("publishing");
		prepareSessionDirectories(paths);
		const instance = { id: crypto.randomUUID(), pid: process.pid };
		const config = await withPendingPluginReferences(
			paths,
			async (references) => {
				const selected = await references.resolve(() =>
					resolveConfig({ plugins: [{ id, enabled: true }] }),
				);
				await references.trackLaunch(instance);
				return selected;
			},
		);
		const latest = await publishFixture(source);
		expect(await Bun.file(first.entry).exists()).toBe(true);

		await saveStoppedSession("publishing", config);
		await seedEndpoint(paths, {
			...instance,
			socketPath: paths.socketPath,
		});
		await collectUnusedPluginPackages();
		expect(await Bun.file(first.entry).exists()).toBe(true);

		await rm(paths.ownerPath);
		await removeSession("publishing");
		expect(await Bun.file(first.entry).exists()).toBe(false);
		expect(await Bun.file(latest.entry).exists()).toBe(true);
	});
});

test("catalog reads the static manifest and activation rejects drift", async () => {
	await withPackageFixture(async (source) => {
		const trace = join(source, "loaded");
		await Bun.write(
			join(source, "index.js"),
			`
			await Bun.write(${JSON.stringify(trace)}, "loaded");
			export default { name: "sample.fixture", version: "1.0.0", apiVersion: ${PLUGIN_API_VERSION}, create: () => ({}) };
		`,
		);
		await writeRecord(join(source, "boathook.plugin.json"), {
			id: "sample.fixture",
			version: "1.0.0",
			apiVersion: PLUGIN_API_VERSION,
			commands: [
				{
					path: ["stale"],
					scope: "page",
					summary: "Stale help",
					usage: "stale",
				},
			],
		});
		const installed = await publishFixture(source);
		expect(
			(await installedPlugins()).get(installed.id)?.commands[0]?.path,
		).toEqual(["stale"]);
		expect(await Bun.file(trace).exists()).toBe(false);
		await expect(loadProductPlugin(installed.entry)).rejects.toMatchObject({
			code: "INVALID_PLUGIN_MANIFEST",
		});
		expect(await Bun.file(trace).exists()).toBe(true);
	});
});

test("plugin manifests describe CLI input and startup configuration", () => {
	const manifest = describePlugin(
		definePlugin({
			name: "sample.report",
			version: "1.0.0",
			optionsSchema: z.object({ label: z.string().default("demo") }),
			create: ({ command }) => ({
				commands: [
					command.session({
						name: "report",
						summary: "Read a report",
						args: z.object({
							limit: z.string().regex(/^\d+$/).transform(Number),
						}),
						run: ({ input }) => input.limit,
					}),
				],
			}),
		}),
	);
	expect(manifest.commands[0]).toMatchObject({
		usage: "boathook --session NAME plugin sample.report report <limit>",
		args: { properties: { limit: { type: "string", pattern: "^\\d+$" } } },
	});
	expect(manifest?.optionsSchema).toMatchObject({
		properties: { label: { default: "demo" } },
	});
});
