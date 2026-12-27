import { expect, test } from "bun:test";
import { chmod, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { githubRelease, remoteArchive } from "../apps/cli/src/cli/upgrade.ts";
import { resolveConfig } from "../packages/core/src/config/session.ts";
import { namedId } from "../packages/core/src/session/paths.ts";

import { sessionSchema } from "../packages/core/src/session/store.ts";
import type { TabSnapshot } from "../packages/core/src/session/tab-state.ts";
import { storage } from "../packages/core/src/storage/index.ts";
import { seedSession } from "./support/records.ts";

function prepareUpgrade(previous: string, scratch: string) {
	return Bun.spawnSync(
		[
			process.execPath,
			join(import.meta.dir, "../apps/cli/src/boathook.ts"),
			"--boathook-install",
			"stop",
			previous,
			"--yes",
		],
		{
			cwd: scratch,
			env: { ...process.env, BOATHOOK_STATE_DIR: join(scratch, "state") },
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		},
	);
}

test("uses the Linux archive and SHA-256 from the configured GitHub Release", async () => {
	const checksum = "a".repeat(64);
	const release = await githubRelease("example/boathook", async (url) => {
		expect(url).toBe(
			"https://api.github.com/repos/example/boathook/releases/latest",
		);
		return Response.json({
			tag_name: "v0.12.0",
			assets: [
				{ name: "boathook-linux-x64-0.12.0-with-plugins.tar.gz" },
				{
					name: "boathook-linux-x64-0.12.0.tar.gz",
					digest: `sha256:${checksum}`,
				},
			],
		});
	});
	expect(remoteArchive(release)).toEqual({
		checksum,
		url: "https://github.com/example/boathook/releases/download/v0.12.0/boathook-linux-x64-0.12.0.tar.gz",
	});
});

test("rejects preview tags and assets without their digest", async () => {
	await expect(
		githubRelease("example/boathook", async () =>
			Response.json({ tag_name: "v0.12.0-beta.1", assets: [] }),
		),
	).rejects.toHaveProperty("code", "RELEASE_INVALID");
	const release = await githubRelease("example/boathook", async () =>
		Response.json({
			tag_name: "v0.12.0",
			assets: [{ name: "boathook-linux-x64-0.12.0.tar.gz" }],
		}),
	);
	expect(() => remoteArchive(release)).toThrow("SHA-256");
});

test("keeps a replacement session running when its predecessor was approved for shutdown", async () => {
	const scratch = await mkdtemp(join(tmpdir(), "bc-upgrade-replaced-"));
	try {
		const previous = join(scratch, "boathook");
		await Bun.write(
			previous,
			`#!/bin/sh
case "$2:$3" in
  --llms-full:) echo '{"ok":true,"data":{"commands":[{"name":"status"},{"name":"stop"}]}}' ;;
  session:list) echo '{"ok":true,"data":[{"name":"qa-first","state":"running","pid":1111},{"name":"qa-next","state":"running","pid":2222}]}' ;;
  status:qa-first) echo '{"ok":true,"data":{"name":"qa-first","state":"running","pid":1111}}' ;;
  status:qa-next)
    if [ -f stopped ]; then
      echo '{"ok":true,"data":{"name":"qa-next","state":"running","pid":3333}}'
    else
      echo '{"ok":true,"data":{"name":"qa-next","state":"running","pid":2222}}'
    fi
    ;;
  stop:*)
    echo "$3" >> stopped
    echo '{"ok":true}'
    ;;
  *) exit 2 ;;
esac
`,
		);
		await chmod(previous, 0o700);
		const receipt = prepareUpgrade(previous, scratch);
		expect(receipt.exitCode).toBe(1);
		expect(receipt.stderr.toString()).toContain("Session qa-next has reopened");
		expect((await Bun.file(join(scratch, "stopped")).text()).trim()).toBe(
			"qa-first",
		);
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
});

test("reports the saved Tab format and pinned plugin API before any session stops", async () => {
	const scratch = await mkdtemp(join(tmpdir(), "bc-upgrade-compatibility-"));
	try {
		const previous = join(scratch, "boathook");
		await Bun.write(
			previous,
			`#!/bin/sh
case "$2:$3" in
  --llms-full:) echo '{"ok":true,"data":{"commands":[{"name":"status"},{"name":"stop"}]}}' ;;
  session:list) echo '{"ok":true,"data":[{"name":"qa-tabs","state":"running","pid":1111}]}' ;;
  status:qa-tabs) echo '{"ok":true,"data":{"name":"qa-tabs","state":"running","pid":1111}}' ;;
  stop:qa-tabs) touch stopped; echo '{"ok":true}' ;;
  *) exit 2 ;;
esac
`,
		);
		await chmod(previous, 0o700);
		const state = join(scratch, "state");
		const plugin = join(scratch, "pinned.mjs");
		await Bun.write(
			plugin,
			'export default { name: "pinned", version: "1.0.0", apiVersion: 3 };',
		);
		const tabs = join(state, "sessions", namedId("qa-tabs"));
		const plugins = join(state, "sessions", namedId("qa-plugin"));
		for (const [directory, name, entries] of [
			[tabs, "qa-tabs", []],
			[plugins, "qa-plugin", [{ id: "pinned", entry: plugin, enabled: true }]],
		] as const) {
			seedSession(directory, {
				name,
				config: await resolveConfig({ plugins: [...entries] }, scratch, {}),
			});
		}
		const checkpoint = {
			version: 1,
			activeTabIndex: 0,
			tabs: [{ url: "about:blank" }, { url: "https://example.com/" }],
		};
		const store = storage().session(tabs);
		const saved = store.read();
		if (!saved) throw Error("missing seed");
		store.checkpoint(saved.revision, checkpoint as unknown as TabSnapshot);

		const receipt = prepareUpgrade(previous, scratch);
		const error = receipt.stderr.toString();
		expect(receipt.exitCode).toBe(1);
		expect(error).toMatch(/qa-tabs.*tab checkpoint.*1.*2/i);
		expect(error).toMatch(/qa-plugin.*pinned.*API 3.*API 6/);
		expect(await Bun.file(join(scratch, "stopped")).exists()).toBe(false);
		expect(store.read()?.tabs).toEqual(checkpoint);
		expect(await readdir(tabs)).toEqual([basename(store.location)]);

		const incompatible = sessionSchema.parse(saved.record);
		Reflect.deleteProperty(incompatible.config, "overrides");
		store.replace(saved.revision, incompatible);
		const refused = prepareUpgrade(previous, scratch);
		expect(refused.exitCode).toBe(1);
		expect(refused.stderr.toString()).toContain(
			"cannot be read by target version",
		);
		expect(await Bun.file(join(scratch, "stopped")).exists()).toBe(false);
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
});

test("requires a fresh checkpoint from a session stopped for upgrade", async () => {
	const scratch = await mkdtemp(join(tmpdir(), "bc-upgrade-checkpoint-"));
	try {
		const previous = join(scratch, "boathook");
		await Bun.write(
			previous,
			`#!/bin/sh
case "$2:$3" in
  --llms-full:) echo '{"ok":true,"data":{"commands":[{"name":"session status"},{"name":"session stop"}]}}' ;;
  session:list) echo '{"ok":true,"data":[{"name":"qa","state":"running","pid":1111}]}' ;;
  session:status) [ "$4" = "qa" ] || exit 2; echo '{"ok":true,"data":{"name":"qa","state":"running","pid":1111}}' ;;
  session:stop) [ "$4" = "qa" ] || exit 2; echo '{"ok":true,"data":{"name":"qa","state":"stopped","checkpoint":"retained"}}' ;;
  *) exit 2 ;;
esac
`,
		);
		await chmod(previous, 0o700);
		const receipt = prepareUpgrade(previous, scratch);
		expect(receipt.exitCode).toBe(1);
		expect(receipt.stderr.toString()).toContain("retained the last saved tabs");
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
});
