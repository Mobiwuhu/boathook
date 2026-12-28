import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	githubRelease,
	remoteArchive,
	upgrade,
} from "../apps/cli/src/cli/upgrade.ts";
import { resolveConfig } from "../packages/core/src/config/session.ts";
import { namedId } from "../packages/core/src/session/paths.ts";

import { sessionSchema } from "../packages/core/src/session/store.ts";
import type { TabSnapshot } from "../packages/core/src/session/tab-state.ts";
import { sessionStore, storage } from "../packages/core/src/storage/index.ts";
import { seedEndpoint, seedSession } from "./support/records.ts";

function prepareUpgrade(
	previous: string,
	scratch: string,
	mode = "--yes",
	candidate?: string,
) {
	return Bun.spawnSync(
		[
			process.execPath,
			join(import.meta.dir, "../scripts/installer/index.ts"),
			"stop",
			previous,
			mode,
			...(candidate ? [candidate] : []),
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

const host = `${process.platform}-${process.arch}`;
const checksums = new Map([
	["linux-x64", "a".repeat(64)],
	["darwin-arm64", "b".repeat(64)],
	["darwin-x64", "c".repeat(64)],
]);

test("selects the host archive and its own digest from a multi-platform release", async () => {
	if (!checksums.has(host)) {
		await expect(upgrade({ check: true })).rejects.toHaveProperty(
			"code",
			"UPGRADE_UNSUPPORTED_PLATFORM",
		);
		return;
	}
	const release = await githubRelease("example/boathook", async (url) => {
		expect(url).toBe(
			"https://api.github.com/repos/example/boathook/releases/latest",
		);
		return Response.json({
			tag_name: "v0.12.0",
			assets: Array.from(checksums, ([platform, digest]) => [
				{ name: `boathook-${platform}-0.12.0-with-plugins.tar.gz` },
				{
					name: `boathook-${platform}-0.12.0.tar.gz`,
					digest: `sha256:${digest}`,
				},
			]).flat(),
		});
	});
	expect(remoteArchive(release)).toEqual({
		checksum: checksums.get(host),
		url: `https://github.com/example/boathook/releases/download/v0.12.0/boathook-${host}-0.12.0.tar.gz`,
	});
});

test("checks a local archive against both the host directory and manifest platform", async () => {
	if (!checksums.has(host)) return;
	const scratch = await mkdtemp(join(tmpdir(), "boathook-archive-"));
	const other = host === "darwin-arm64" ? "darwin-x64" : "darwin-arm64";
	async function check(directory: string, platform: string) {
		const root = `boathook-${directory}`;
		await mkdir(join(scratch, root), { recursive: true });
		await Bun.write(
			join(scratch, root, "manifest.json"),
			JSON.stringify({ platform, version: "999.0.0" }),
		);
		const archive = join(scratch, "local.tar.gz");
		const tar = Bun.spawnSync(["tar", "-czf", archive, "-C", scratch, root]);
		expect(tar.exitCode).toBe(0);
		return upgrade({ check: true, archive });
	}
	try {
		await expect(check(host, host)).resolves.toMatchObject({
			state: "available",
			toVersion: "999.0.0",
		});
		await expect(check(host, other)).rejects.toHaveProperty(
			"code",
			"RELEASE_INVALID",
		);
		await expect(check(other, host)).rejects.toHaveProperty(
			"code",
			"RELEASE_INVALID",
		);
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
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
			assets: [{ name: `boathook-${host}-0.12.0.tar.gz` }],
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
		const store = sessionStore(tabs);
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
		expect(store.location).toBe(join(state, "boathook.db"));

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

test("preflight checks the session profile and every saved template before shutdown", async () => {
	const scratch = await mkdtemp(join(tmpdir(), "bc-upgrade-profiles-"));
	try {
		const root = join(scratch, "state");
		const directory = join(root, "sessions", namedId("qa"));
		seedSession(directory, {
			name: "qa",
			config: await resolveConfig({}, scratch, {}),
		});
		const previous = join(scratch, "boathook");
		await Bun.write(
			previous,
			'#!/bin/sh\n[ "$2:$3" = session:list ] || echo called >> called\necho \'{"ok":true,"data":[]}\'\n',
		);
		await chmod(previous, 0o700);
		const missing = prepareUpgrade(previous, scratch);
		expect(missing.exitCode).toBe(1);
		expect(missing.stderr.toString()).toContain("qa");
		await mkdir(join(directory, "profile"));
		const version = crypto.randomUUID();
		storage().templates(root).publish(namedId("saved"), {
			name: "saved",
			version,
			state: "ready",
			savedAt: new Date().toISOString(),
		});
		const broken = prepareUpgrade(previous, scratch);
		expect(broken.exitCode).toBe(1);
		expect(broken.stderr.toString()).toContain("saved");
		expect(await Bun.file(join(scratch, "called")).exists()).toBe(false);
		await mkdir(join(root, "templates", version), { recursive: true });
		expect(prepareUpgrade(previous, scratch).exitCode).toBe(0);
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
});

test("a blocked home path requires a fresh inventory from the verified candidate", async () => {
	const scratch = await mkdtemp(join(tmpdir(), "bc-upgrade-managed-home-"));
	try {
		const previous = join(scratch, "boathook");
		const root = join(scratch, "state");
		const dir = join(root, "sessions", namedId("saved"));
		const candidate = join(scratch, "candidate");
		await Bun.write(
			candidate,
			`#!/bin/sh
[ "$2:$3" = session:list ] || { touch unexpected; exit 2; }
if [ -f live ]; then
  echo '{"ok":true,"data":[{"name":"saved","state":"running","pid":42}]}'
else
  echo '{"ok":true,"data":[{"name":"saved","state":"stopped"}]}'
fi
`,
		);
		await chmod(candidate, 0o700);
		const attempt = (mode = "--yes") =>
			prepareUpgrade(previous, scratch, mode, candidate);
		async function refuseList(code: string) {
			await Bun.write(
				previous,
				`#!/bin/sh
[ "$2:$3" = session:list ] || { touch unexpected; exit 2; }
echo '{"ok":false,"error":{"code":"${code}","message":"old storage error"}}'
exit 1
`,
			);
			await chmod(previous, 0o700);
		}
		await refuseList("STORAGE_UNAVAILABLE");
		expect(attempt().exitCode).toBe(1);
		const store = seedSession(dir, {
			name: "saved",
			config: await resolveConfig({}, scratch, {}),
		});
		await mkdir(join(dir, "profile"));
		const saved = store.read();
		for (const mode of ["--yes", "--check-stopped"]) {
			expect(attempt(mode).exitCode).toBe(0);
		}
		expect(store.read()).toEqual(saved);
		await refuseList("STORAGE_BUSY");
		expect(attempt().exitCode).toBe(1);
		await refuseList("STORAGE_UNAVAILABLE");
		store.reserve({ name: "saved" });
		expect(attempt().exitCode).toBe(1);
		store.clearReservation();
		await seedEndpoint({
			dir,
			ownerPath: join(dir, "daemon-instance.json"),
			socketPath: join(dir, "daemon.sock"),
		});
		await Bun.write(join(scratch, "live"), "");
		expect(attempt("--check-stopped").exitCode).toBe(1);
		expect(store.endpoint()?.pid).toBe(process.pid);
		expect(await Bun.file(join(scratch, "unexpected")).exists()).toBe(false);
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
});

test("stop all confirmed sessions and leave unknown sessions alone, including a late unknown status", async () => {
	const scratch = await mkdtemp(join(tmpdir(), "bc-upgrade-unknown-"));
	try {
		const previous = join(scratch, "boathook");
		await Bun.write(
			previous,
			`#!/bin/sh
case "$2:$3" in
  --llms-full:) echo '{"ok":true,"data":{"commands":[{"name":"session status"},{"name":"session stop"}]}}' ;;
  session:list)
    if [ -f finished ]; then
      echo '{"ok":true,"data":[{"name":"unknown","state":"unknown"},{"name":"@01234567890123456789","state":"unknown"}]}'
    else
      echo '{"ok":true,"data":[{"name":"one","state":"running","pid":11},{"name":"unknown","state":"unknown"},{"name":"@01234567890123456789","state":"unknown"},{"name":"late","state":"running","pid":22},{"name":"two","state":"running","pid":33},{"name":"already","state":"stopped"}]}'
    fi ;;
  session:status)
    case "$4" in
      one) echo '{"ok":true,"data":{"name":"one","state":"running","pid":11}}' ;;
      late) echo '{"ok":true,"data":{"name":"late","state":"unknown"}}' ;;
      two) echo '{"ok":true,"data":{"name":"two","state":"running","pid":33}}' ;;
      *) exit 2 ;;
    esac ;;
  session:stop) echo "$4" >> stopped; echo '{"ok":true}' ;;
  *) exit 2 ;;
esac
`,
		);
		await chmod(previous, 0o700);
		expect(prepareUpgrade(previous, scratch).exitCode).toBe(0);
		await Bun.write(join(scratch, "finished"), "");
		expect(prepareUpgrade(previous, scratch, "--check-stopped").exitCode).toBe(
			0,
		);
		expect(await Bun.file(join(scratch, "stopped")).text()).toBe("one\ntwo\n");
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
});

test("an active launch reported by the previous CLI prevents any stops", async () => {
	const scratch = await mkdtemp(join(tmpdir(), "bc-upgrade-launch-"));
	try {
		const previous = join(scratch, "boathook");
		await Bun.write(
			previous,
			`#!/bin/sh
[ "$3" = list ] || { touch stopped; exit 1; }
echo '{"ok":true,"data":[{"name":"qa","state":"running","pid":1234},{"name":"launching","state":"starting"}]}'
`,
		);
		await chmod(previous, 0o700);
		const result = prepareUpgrade(previous, scratch);
		expect(result.exitCode).toBe(1);
		expect(result.stderr.toString()).toContain("launching");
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
