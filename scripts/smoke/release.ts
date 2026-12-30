import assert from "node:assert/strict";
import {
	chmod,
	mkdir,
	mkdtemp,
	readdir,
	realpath,
	rm,
	stat,
	symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { PLUGIN_API_VERSION } from "@boathook/plugin-sdk";
import { releaseDirectoryName } from "../../apps/cli/src/cli/release.ts";
import { videoDimensions } from "../../packages/core/src/artifacts/video-export.ts";
import {
	checkNpmArchive,
	npmArchiveName,
	npmPackages,
} from "../release-packages.ts";

const archives = process.argv.slice(2);
assert(archives.length > 0, "Usage: bun run test:release RELEASE.tar.gz [...]");
const storage = await mkdtemp(join(tmpdir(), "boathook-release-"));
const env = { ...process.env };
delete env.BOATHOOK_CHROME_EXECUTABLE;
delete env.BOATHOOK_SESSION;
delete env.BOATHOOK_FFMPEG;
delete env.BUN_BE_BUN;
env.BOATHOOK_STATE_DIR = join(storage, "state");
env.BOATHOOK_BIN_DIR = join(storage, "bin");
env.PLAYWRIGHT_BROWSERS_PATH = join(storage, "empty-browser-cache");
const binary = join(env.BOATHOOK_BIN_DIR, "boathook");
const npmDirectory = process.env.BOATHOOK_SMOKE_NPM_DIR;

async function run(args: string[], cwd = storage): Promise<string> {
	const child = Bun.spawn(args, {
		cwd,
		env,
		stdout: "pipe",
		stderr: "inherit",
	});
	const output = await new Response(child.stdout).text();
	assert.equal(await child.exited, 0, `${args.join(" ")}\n${output}`);
	return output;
}

async function checkNpmPackages(
	directory: string,
	version: string,
): Promise<void> {
	for (const id of npmPackages) {
		const file = join(directory, npmArchiveName(id, version));
		checkNpmArchive(file, id, version);
		const entries = (await run(["tar", "-tzf", file])).trim().split("\n");
		assert(entries.includes("package/README.md"), id);
		assert(entries.includes("package/README.zh-CN.md"), id);
	}
	const headers = join(directory, npmArchiveName("headers", version));
	assert.match(
		await run([
			"tar",
			"-xOzf",
			headers,
			"package/dist/licenses/THIRD-PARTY.md",
		]),
		/^# Third-party notices/,
	);
	const { data: installed } = JSON.parse(
		await run([binary, "--json", "plugin", "install", headers]),
	);
	assert.equal(installed.id, "headers");
	assert.equal(installed.version, version);

	const project = join(storage, "sdk-project");
	await mkdir(project);
	await Bun.write(join(project, "package.json"), '{"private":true}');
	await run(
		[
			process.execPath,
			"add",
			"--ignore-scripts",
			join(directory, npmArchiveName("plugin-sdk", version)),
		],
		project,
	);
	await run(
		[
			process.execPath,
			"-e",
			`import { definePlugin, getLanguage, PLUGIN_API_VERSION } from "@boathook/plugin-sdk";
			if (getLanguage() !== "en") process.exit(1);
			if (typeof definePlugin !== "function" || PLUGIN_API_VERSION !== ${PLUGIN_API_VERSION}) process.exit(1);`,
		],
		project,
	);
	console.log(`PASS: standalone headers and plugin SDK packages at ${version}`);
}

try {
	// Install core first so the optional plugins exercise upgrades in place.
	archives.sort(
		(a, b) =>
			Number(a.endsWith("-with-plugins.tar.gz")) -
			Number(b.endsWith("-with-plugins.tar.gz")),
	);
	for (const [index, archive] of archives.entries()) {
		const directory = join(storage, String(index));
		await mkdir(directory);
		await run(["tar", "-xzf", resolve(archive), "-C", directory]);
		const release = join(directory, releaseDirectoryName);
		const { version, plugins, chrome } = (await Bun.file(
			join(release, "manifest.json"),
		).json()) as {
			version: string;
			chrome: { version: string };
			plugins: Array<{ id: string; version: string; file: string }>;
		};
		const notices = await Bun.file(
			join(release, "licenses", "THIRD-PARTY.md"),
		).text();
		assert.match(notices, /patchright-core@.+Apache-2[.]0/);
		assert.match(notices, /rotating-file-stream@.+MIT/);
		for (const name of ["axe-core", "@axe-core/playwright", "mediabunny"]) {
			const entry = notices
				.split("\n")
				.find((line) => line.startsWith(`- \`${name}@`));
			assert.ok(
				entry?.includes("MPL-2.0") && entry.includes("[Corresponding source]("),
				name,
			);
		}
		// The AOT binary must be able to load the verified installer-only module
		// without a separate Bun installation or touching real user state.
		assert.match(
			await Bun.file(join(release, "checksums.txt")).text(),
			/^[a-f0-9]{64} {2}install-state[.]mjs$/m,
		);
		if (!plugins.length && Bun.semver.order(version, "9.7.0") > 0) {
			const fixture = join(storage, "legacy");
			const old = join(fixture, "releases/9.7.0/bin/boathook");
			await mkdir(dirname(old), { recursive: true, mode: 0o700 });
			await mkdir(join(fixture, "run"));
			await Bun.write(join(fixture, "config.json"), "{}");
			await Bun.write(
				old,
				`#!/bin/sh
case "$2" in
version) echo '{"ok":true,"data":{"version":"boathook 9.7.0 (test)"}}' ;;
session) test "$3" = list || exit 1; echo '{"ok":true,"data":[]}' ;;
*) exit 1 ;;
esac
`,
			);
			await chmod(old, 0o700);
			await symlink(old, join(fixture, "boathook"));
			const preview = await run(
				[
					"env",
					`BOATHOOK_STATE_DIR=${fixture}`,
					`BOATHOOK_BIN_DIR=${fixture}`,
					"bash",
					"install.sh",
					"--dry-run",
				],
				release,
			);
			assert.match(preview, /Import 9.7.0 JSON/);
			await assert.rejects(stat(join(fixture, "boathook.db")), {
				code: "ENOENT",
			});
		}
		await run(["bash", "install.sh", "--dry-run"], release);
		if (index === 0)
			await assert.rejects(stat(env.BOATHOOK_STATE_DIR), { code: "ENOENT" });
		await run(["bash", "install.sh"], release);
		// Check the packaged CLI on each release runner, including both Macs.
		const check = JSON.parse(
			await run([
				binary,
				"--json",
				"upgrade",
				"--archive",
				resolve(archive),
				"--check",
			]),
		);
		assert.equal(check.data.state, "current");
		assert.equal(check.data.fromVersion, version);
		assert.equal(check.data.toVersion, version);
		const exportSettings = async (name: string) => {
			const path = join(directory, name);
			const { data } = JSON.parse(
				await run([
					binary,
					"--json",
					"config",
					"global",
					"export",
					"--out",
					path,
				]),
			);
			assert.equal(data.path, path);
			assert.equal((await stat(path)).mode & 0o777, 0o600);
			return { source: await Bun.file(path).text(), revision: data.revision };
		};
		const initial = await exportSettings("installed.jsonc");
		if (index === 0) {
			assert.equal(initial.revision, 1);
			assert.deepEqual(Bun.JSONC.parse(initial.source), {
				language: "en",
				browser: {
					args: ["--disable-features=LocalNetworkAccessChecks"],
				},
				session: { stopIfIdleFor: "1d", deleteIfIdleFor: "7d" },
			});
		}
		const installedRelease = join(env.BOATHOOK_STATE_DIR, "releases", version);
		const ffmpegLicense = join(installedRelease, "licenses", "ffmpeg");
		assert(
			(await Bun.file(join(ffmpegLicense, "SOURCE.txt")).text()).includes(
				`/releases/download/v${version}/ffmpeg-source-${version}.tar.gz`,
			),
		);
		for (const file of ["COPYING.GPLv2", "COPYING.x264", "LICENSE.libvpx"]) {
			assert(Bun.file(join(ffmpegLicense, file)).size > 0, file);
		}
		assert.deepEqual((await readdir(join(installedRelease, "bin"))).sort(), [
			"boathook",
			"ffmpeg",
		]);
		await assert.rejects(stat(join(installedRelease, "install-state.mjs")), {
			code: "ENOENT",
		});
		const runtimeFiles = ["bin/boathook", "chrome/chrome"];
		const runtimeInodes = await Promise.all(
			runtimeFiles.map(
				async (file) => (await stat(join(installedRelease, file))).ino,
			),
		);
		const custom = '// Preserve this comment\n{"browser":{"args":[]}}';
		const input = join(directory, "custom.jsonc");
		await Bun.write(input, custom);
		const { data: saved } = JSON.parse(
			await run([
				binary,
				"--json",
				"config",
				"global",
				"apply",
				input,
				"--if-revision",
				String(initial.revision),
			]),
		);
		assert.equal(saved.revision, initial.revision + 1);
		const listPlugins = async () =>
			JSON.parse(await run([binary, "--json", "plugin", "list"])).data;
		const installed = await listPlugins();
		await run(["bash", "install.sh"], release);
		assert.deepEqual(
			await listPlugins(),
			installed,
			"Reinstalling the same version must reuse installed plugin entries",
		);
		assert.deepEqual(await exportSettings("reinstalled.jsonc"), {
			source: custom,
			revision: saved.revision,
		});
		assert.deepEqual(
			await Promise.all(
				runtimeFiles.map(
					async (file) => (await stat(join(installedRelease, file))).ino,
				),
			),
			runtimeInodes,
			"Reinstalling the same version must reuse the CLI and Chrome",
		);
		assert(
			(await run([binary, "--version"])).startsWith(`boathook ${version} (`),
		);
		const doctor = JSON.parse(await run([binary, "--json", "doctor"]));
		assert.equal(doctor.ok, true);
		assert.equal(doctor.data.packageManager, await realpath(binary));
		for (const { id, version, file } of plugins) {
			const notice = await run([
				"tar",
				"-xOzf",
				join(release, file),
				"package/dist/licenses/THIRD-PARTY.md",
			]);
			assert.ok(notice.startsWith("# Third-party notices"));
			assert(
				installed.some(
					(plugin: { id: string; version: string }) =>
						plugin.id === id && plugin.version === version,
				),
				id,
			);
		}
		const selected = plugins.map(({ id }) => ({ id }));
		if (npmDirectory && index === 0) {
			assert.equal(
				installed.length,
				0,
				"The public CLI installs with zero plugins.",
			);
			await checkNpmPackages(resolve(npmDirectory), version);
			selected.push({ id: "headers" });
		}
		// A broken PATH encoder ensures the installed release selects its own binary.
		const fakeBin = join(directory, "fake-bin");
		await mkdir(fakeBin, { recursive: true });
		await Bun.write(join(fakeBin, "ffmpeg"), "#!/bin/sh\nexit 73\n");
		await chmod(join(fakeBin, "ffmpeg"), 0o755);
		env.PATH = `${fakeBin}:${env.PATH}`;
		const config = join(directory, "session-config.json");
		await Bun.write(config, JSON.stringify({ plugins: selected }));
		const started = JSON.parse(
			await run([
				binary,
				"--json",
				"session",
				"start",
				"qa",
				"--config",
				config,
			]),
		);
		try {
			assert.equal(
				started.data.idleTimeout,
				0,
				"preserved browser-only configuration has no idle timer",
			);
			const active = JSON.parse(
				await run([binary, "--json", "--session", "qa", "plugin", "list"]),
			).data;
			assert.deepEqual(
				active.map(({ id }: { id: string }) => id),
				selected.map(({ id }) => id),
			);
			await run([binary, "--session", "qa", "snapshot", "-i"]);
			const video = join(storage, "release-smoke.webm");
			const trace = join(storage, "release-smoke.zip");
			const scope = [binary, "--session", "qa"];
			const actual = (
				await run([...scope, "run-code", "page.context().browser().version()"])
			).trim();
			assert.equal(actual, chrome.version);
			console.log(`PASS: installed Chrome ${actual}`);
			await run([...scope, "trace", "start", "--screenshots"]);
			assert.match(
				await run([...scope, "video", "start", "--size", "640x480"]),
				/--size does not apply/,
			);
			const html = `
				<title>Release smoke</title><h1>Recording Chrome</h1>
				<main id="swatch" style="width:320px;height:180px"></main>
				<script>
					const swatch = document.querySelector("#swatch");
					let frames = 0;
					function paint() {
						frames += 1;
						swatch.style.backgroundColor = frames % 2 ? "red" : "blue";
						document.body.dataset.frames = String(frames);
						requestAnimationFrame(paint);
					}
					requestAnimationFrame(paint);
				</script>`;
			await run([
				...scope,
				"goto",
				`data:text/html,${encodeURIComponent(html)}`,
			]);
			// DOMContentLoaded can precede delivery of the first screencast frame.
			await run([
				...scope,
				"wait",
				"--fn",
				"Number(document.body.dataset.frames) >= 12",
			]);
			assert.match(
				await run([...scope, "video", "stop", "--out", video]),
				/\(\d+x\d+,/,
			);
			await run([...scope, "trace", "stop", "--out", trace]);
			const header = await Bun.file(video).slice(0, 4).arrayBuffer();
			assert.deepEqual([...new Uint8Array(header)], [0x1a, 0x45, 0xdf, 0xa3]);
			const events = await run(["unzip", "-p", trace, "trace.trace"]);
			assert.match(events, /"type":"screencast-frame"/);
			await run([...scope, "tab", "rename", "capture"]);
			await run([
				...scope,
				"tab",
				"new",
				"data:text/html,<title>Other</title>",
				"--name",
				"other",
			]);
			const target = [...scope, "--tab", "capture"];
			assert.match(
				await run([...target, "video", "start", "--size", "640x480"]),
				/640x480/,
			);
			assert.equal((await run([...scope, "title"])).trim(), "Other");
			// Closing the CLI's current tab must leave the targeted recorder alive.
			await run([...scope, "tab", "close"]);
			await run([...target, "goto", "data:text/html,<h1>Standalone</h1>"]);
			const solo = join(storage, "solo.webm");
			const saved = JSON.parse(
				await run([...scope, "--json", "video", "stop", "--out", solo]),
			);
			const { elapsedSeconds, actionTimestamps, actions, ...core } = saved.data;
			assert(Number.isInteger(elapsedSeconds) && elapsedSeconds >= 0);
			const sizeBytes = (await stat(solo)).size;
			assert(sizeBytes > 0);
			assert.deepEqual(core, {
				path: solo,
				size: { width: 640, height: 480 },
				sizeBytes,
			});
			assert(Array.isArray(actionTimestamps) && actionTimestamps.length >= 1);
			assert(
				Array.isArray(actions) && actions.length === actionTimestamps.length,
			);
			assert.deepEqual(saved.attachments, [
				{ name: "Video", path: solo, contentType: "video/webm" },
			]);
			const mp4 = join(storage, "release-smoke.mp4");
			await run([...scope, "video", "start", "--cursor"]);
			await run([
				...scope,
				"goto",
				`data:text/html,${encodeURIComponent(html)}`,
			]);
			await run([
				...scope,
				"wait",
				"--fn",
				"Number(document.body.dataset.frames) >= 12",
			]);
			await run([...scope, "video", "stop", "--out", mp4]);
			assert.ok(
				await videoDimensions(Bun.file(mp4), "avc"),
				"installed MP4 must contain H.264 video",
			);
			console.log("PASS: bundled FFmpeg records WebM and exports H.264 MP4");
		} finally {
			await run([binary, "session", "stop", "qa"]);
		}
		console.log(
			"PASS: installed " +
				archive +
				" and loaded " +
				selected.length +
				" plugins",
		);
	}
} finally {
	await rm(storage, { recursive: true, force: true });
}
