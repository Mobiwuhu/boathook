import { expect, test } from "bun:test";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { githubRelease, remoteArchive } from "../apps/cli/src/cli/upgrade.ts";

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
  ls:) echo '{"ok":true,"data":[{"name":"qa-first","state":"running","pid":1111},{"name":"qa-next","state":"running","pid":2222}]}' ;;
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
		const receipt = Bun.spawnSync(
			[
				process.execPath,
				join(import.meta.dir, "../scripts/install-upgrade.ts"),
				previous,
				"--yes",
			],
			{ cwd: scratch, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
		);
		expect(receipt.exitCode).toBe(1);
		expect(receipt.stderr.toString()).toContain("qa-next 已重开");
		expect((await Bun.file(join(scratch, "stopped")).text()).trim()).toBe(
			"qa-first",
		);
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
});
