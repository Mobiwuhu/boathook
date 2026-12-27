import assert from "node:assert/strict";
import {
	chmod,
	mkdir,
	mkdtemp,
	readlink,
	realpath,
	rm,
	stat,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PLUGIN_API_VERSION } from "@boathook/plugin-sdk";
import { pluginManifestFile } from "@boathook/plugin-sdk/manifest";
import { releaseDirectoryName } from "../../apps/cli/src/cli/release.ts";

const [base, next] = process.argv.slice(2).map((arg) => resolve(arg));
assert(base && next, "Usage: bun run test:upgrade BASE.tar.gz NEXT.tar.gz");
const scratch = await mkdtemp(join(tmpdir(), "bc-upgrade-smoke-"));
const state = join(scratch, "state");
const bin = join(scratch, "bin");
const binary = join(bin, "boathook");
const env: NodeJS.ProcessEnv = {
	...process.env,
	BOATHOOK_STATE_DIR: state,
	BOATHOOK_BIN_DIR: bin,
};
delete env.BOATHOOK_CHROME_EXECUTABLE;
delete env.BOATHOOK_SESSION;
delete env.BUN_BE_BUN;
const page = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	fetch() {
		return new Response("<!doctype html><title>Upgrade smoke</title>", {
			headers: { "content-type": "text/html" },
		});
	},
});

async function run(
	args: string[],
	settings: { success?: boolean; input?: string } = {},
) {
	const child = Bun.spawn(args, {
		cwd: scratch,
		env,
		stdin:
			settings.input === undefined ? "ignore" : Buffer.from(settings.input),
		stdout: "pipe",
		stderr: "pipe",
	});
	const [code, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	assert.equal(
		code === 0,
		settings.success ?? true,
		JSON.stringify({ args, code, stdout, stderr }),
	);
	return stdout.trim();
}

async function declineInTerminal(args: string[]) {
	let output = "";
	let prompted = false;
	const decoder = new TextDecoder();
	const child = Bun.spawn(args, {
		cwd: scratch,
		env,
		signal: AbortSignal.timeout(30_000),
		terminal: {
			data(terminal, chunk) {
				output += decoder.decode(chunk, { stream: true });
				if (!prompted && output.includes("[y/N]")) {
					prompted = true;
					terminal.write("\n");
				}
			},
		},
	});
	try {
		assert.notEqual(await child.exited, 0, output);
		assert(prompted, output);
		assert.match(output, /qa.*浏览器资料/);
		assert.match(output, /已取消升级/);
	} finally {
		child.terminal?.close();
	}
}

async function unpack(archive: string, name: string) {
	const directory = join(scratch, name);
	await mkdir(directory);
	await run(["tar", "-xzf", archive, "-C", directory]);
	return join(directory, releaseDirectoryName);
}

const started = new Set<string>();
const status = async (name: string) =>
	JSON.parse(await run([binary, "--json", "session", "status", name])).data;
const tabs = async (name: string) =>
	JSON.parse(await run([binary, "--json", "--session", name, "tab", "list"]))
		.data;

// The source archive goes away before the upgrade. Reopening must use the
// installed package, including its original entry in the session configuration.
async function installFixture() {
	const id = "upgrade-fixture";
	const version = "1.0.0";
	const apiVersion = PLUGIN_API_VERSION;
	const file = join(scratch, "fixture.tgz");
	const archive = new Bun.Archive(
		{
			"package/package.json": JSON.stringify({
				name: id,
				version,
				type: "module",
				exports: "./index.js",
			}),
			"package/index.js": `export default {name:"${id}",version:"${version}",apiVersion:${apiVersion},create(){return {}}}`,
			[`package/${pluginManifestFile}`]: JSON.stringify({
				id,
				version,
				apiVersion,
				commands: [],
			}),
		},
		{ compress: "gzip" },
	);
	await Bun.write(file, await archive.bytes());
	const installed = JSON.parse(
		await run([binary, "--json", "plugin", "install", file]),
	).data;
	await rm(file);
	return async (session?: string) => {
		const { data } = JSON.parse(
			await run([
				binary,
				"--json",
				...(session ? ["--session", session] : []),
				"plugin",
				"list",
			]),
		);
		const plugin = data.find((item: { id: string }) => item.id === id);
		assert.equal(plugin?.version, version);
		assert.equal(plugin.entry, installed.entry);
		return id;
	};
}

try {
	const before = await unpack(base, "base");
	const damaged = await unpack(next, "candidate");
	const from = (await Bun.file(join(before, "manifest.json")).json()).version;
	const { version: to, chrome } = await Bun.file(
		join(damaged, "manifest.json"),
	).json();
	assert(Bun.semver.order(to, from) > 0);

	await run(["bash", join(before, "install.sh")]);
	const exportSettings = async (name: string) => {
		const path = join(scratch, name);
		const { data } = JSON.parse(
			await run([
				binary,
				"--json",
				"config",
				"export",
				"--global",
				"--out",
				path,
			]),
		);
		return { source: await Bun.file(path).text(), revision: data.revision };
	};
	const initial = await exportSettings("installed.jsonc");
	assert.equal(initial.revision, 1);
	const custom =
		'// Preserve this comment\n{"language":"zh-CN","browser":{"args":[]}}';
	const { data: saved } = JSON.parse(
		await run(
			[
				binary,
				"--json",
				"config",
				"apply",
				"--global",
				"--config",
				"-",
				"--if-revision",
				String(initial.revision),
			],
			{ input: custom },
		),
	);
	assert.equal(saved.revision, initial.revision + 1);
	const previous = await readlink(binary);
	assert.equal(previous, join(state, "releases", from, "bin/boathook"));
	const checkPlugin = await installFixture();
	await run([
		binary,
		"session",
		"start",
		"qa",
		"--url",
		page.url.href,
		"--plugin",
		await checkPlugin(),
	]);
	started.add("qa");
	await checkPlugin("qa");
	await run([
		binary,
		"--session",
		"qa",
		"eval",
		'localStorage.setItem("upgrade-test", "retained")',
	]);
	await run([
		binary,
		"--session",
		"qa",
		"tab",
		"new",
		new URL("/saved-tab", page.url).href,
	]);
	const savedTabs = await tabs("qa");
	const pid = (await status("qa")).pid;
	assert.equal(typeof pid, "number");

	const check = JSON.parse(
		await run([binary, "--json", "upgrade", "--archive", next, "--check"]),
	);
	assert.equal(check.data.state, "available");
	assert.equal(check.data.toVersion, to);
	assert.equal(await readlink(binary), previous);
	assert.equal((await status("qa")).pid, pid);
	console.log(
		"PASS: checking reports the next version without switching the executable",
	);

	await Bun.write(join(damaged, "licenses/Bun.txt"), "corrupt license");
	const badArchive = join(scratch, "damaged.tar.gz");
	await run([
		"tar",
		"-czf",
		badArchive,
		"-C",
		join(scratch, "candidate"),
		releaseDirectoryName,
	]);
	const failed = JSON.parse(
		await run([binary, "--json", "upgrade", "--archive", badArchive, "--yes"], {
			success: false,
		}),
	);
	assert.equal(failed.error.code, "UPGRADE_INSTALL_FAILED");
	assert.equal(await readlink(binary), previous);
	assert.equal((await status("qa")).pid, pid);
	console.log("PASS: a damaged release leaves the existing executable active");

	const unconfirmed = JSON.parse(
		await run([binary, "--json", "upgrade", "--archive", next], {
			success: false,
			input: "y\n",
		}),
	);
	assert.equal(unconfirmed.error.code, "UPGRADE_INSTALL_FAILED");
	assert.match(unconfirmed.error.message, /qa.*--yes/);
	assert.equal(await readlink(binary), previous);
	assert.equal((await status("qa")).pid, pid);
	const preparedChrome = join(state, "releases", to, "chrome", "chrome");
	const chromeMode = (await stat(preparedChrome)).mode;
	await chmod(preparedChrome, chromeMode & ~0o111);
	try {
		const retry = JSON.parse(
			await run([binary, "--json", "upgrade", "--archive", next, "--yes"], {
				success: false,
			}),
		);
		assert.equal(retry.error.code, "UPGRADE_INSTALL_FAILED");
		assert.match(retry.error.message, /Chrome 不可执行/);
		assert.equal(await readlink(binary), previous);
		assert.equal((await status("qa")).pid, pid);
	} finally {
		await chmod(preparedChrome, chromeMode);
	}
	console.log(
		"PASS: retry rechecks the prepared Chrome before stopping sessions",
	);
	await declineInTerminal([binary, "upgrade", "--archive", next]);
	await declineInTerminal([
		"bash",
		"-c",
		'exec "$@" </dev/tty',
		"test",
		binary,
		"upgrade",
		"--archive",
		next,
	]);
	assert.equal(await readlink(binary), previous);
	assert.equal((await status("qa")).pid, pid);
	console.log(
		"PASS: piped confirmation is ignored and terminal confirmation defaults to cancel",
	);

	await run([binary, "session", "start", "qa-busy", "--url", page.url.href]);
	started.add("qa-busy");
	const occupied = join(scratch, "occupied");
	// The installed base must support run-code before the upgrade starts.
	const busy = run(
		[
			binary,
			"--json",
			"--session",
			"qa-busy",
			"--timeout",
			"60000",
			"run-code",
			`await Bun.write(${JSON.stringify(occupied)}, "started"); await new Promise(() => {});`,
		],
		{ success: false },
	);
	const deadline = performance.now() + 5_000;
	while (!(await Bun.file(occupied).exists())) {
		assert(performance.now() < deadline, "Busy test command failed to start");
		await Bun.sleep(20);
	}
	const [failure, disconnected] = await Promise.all([
		run([binary, "--json", "upgrade", "--archive", next, "--yes"], {
			success: false,
		}),
		busy,
	]);
	const refused = JSON.parse(failure);
	assert.equal(refused.error.code, "UPGRADE_INSTALL_FAILED");
	assert.match(refused.error.message, /保留了上次保存的标签页/);
	assert.equal(JSON.parse(disconnected).error.code, "SESSION_DISCONNECTED");
	assert.equal(await readlink(binary), previous);
	assert.equal((await status("qa")).state, "stopped");
	assert.equal((await status("qa-busy")).state, "stopped");
	console.log(
		"PASS: a stuck command retains the last checkpoint and blocks activation until retry",
	);

	const updated = JSON.parse(
		await run([binary, "--json", "upgrade", "--archive", next, "--yes"]),
	);
	assert.equal(updated.data.state, "upgraded");
	assert.equal(updated.data.fromVersion, from);
	assert.equal(updated.data.toVersion, to);
	assert.deepEqual(await exportSettings("upgraded.jsonc"), {
		source: custom,
		revision: saved.revision,
	});
	const release = join(state, "releases", to);
	assert.equal(await readlink(binary), join(release, "bin/boathook"));
	const doctor = JSON.parse(await run([binary, "--json", "doctor"])).data;
	assert.equal(doctor.packageManager, await realpath(binary));
	assert.equal(doctor.chrome, join(await realpath(release), "chrome/chrome"));
	assert.equal((await status("qa")).state, "stopped");
	assert.equal((await status("qa-busy")).state, "stopped");
	await checkPlugin();
	await run([binary, "session", "start", "qa"]);
	await checkPlugin("qa");
	console.log(
		"PASS: the installed plugin and the session retain the same package entry",
	);
	assert.deepEqual(await tabs("qa"), savedTabs);
	const actual = await run([
		binary,
		"--session",
		"qa",
		"run-code",
		"page.context().browser().version()",
	]);
	assert.equal(actual, chrome.version);
	console.log(`PASS: upgraded Chrome ${actual}`);
	assert.equal(
		await run([
			binary,
			"--session",
			"qa",
			"run-code",
			"async page => page.title()",
		]),
		"Upgrade smoke",
	);
	assert.equal(
		await run([
			binary,
			"--session",
			"qa",
			"eval",
			'localStorage.getItem("upgrade-test")',
		]),
		"retained",
	);
	assert.equal(
		JSON.parse(await run([binary, "--json", "upgrade", "--archive", next])).data
			.state,
		"current",
	);
	console.log(
		`PASS: upgraded ${from} to ${to}, activated the new CLI and Chrome, and reopened the saved profile`,
	);
} finally {
	try {
		for (const name of started) await run([binary, "session", "stop", name]);
	} finally {
		page.stop(true);
		await rm(scratch, { recursive: true, force: true });
	}
}
