import { afterEach, beforeEach, expect, test } from "bun:test";
import {
	mkdir,
	mkdtemp,
	readlink,
	realpath,
	rm,
	stat,
	symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConfigProgram } from "../apps/cli/src/cli/config.ts";
import { storage } from "../packages/core/src/storage/index.ts";
import { setSettings } from "./support/records.ts";

const repo = join(import.meta.dir, "..");
const cli = join(repo, "apps/cli/src/boathook.ts");
let directory: string;
let root: string;
let bin: string;
beforeEach(async () => {
	directory = await realpath(
		await mkdtemp(join(tmpdir(), "boathook-global-config-")),
	);
	root = join(directory, "state");
	bin = join(directory, "bin");
});
afterEach(() => rm(directory, { recursive: true, force: true }));

const installer = join(repo, "scripts/installer/index.ts");
function run(args: string[], input?: string | Uint8Array, program = cli) {
	const result = Bun.spawnSync([process.execPath, program, ...args], {
		cwd: program === installer ? repo : directory,
		env: {
			...process.env,
			HOME: directory,
			BOATHOOK_SESSION: "",
			BOATHOOK_STATE_DIR: root,
			BOATHOOK_BIN_DIR: bin,
			BOATHOOK_EXPECTED_ENTRY: "",
		},
		stdin: input === undefined ? "ignore" : Buffer.from(input),
	});
	const stdout = result.stdout.toString();
	const stderr = result.stderr.toString();
	expect(stdout + stderr).not.toContain("private-test-value");
	return { code: result.exitCode, stdout, stderr };
}

function config(args: string[], input?: string | Uint8Array) {
	const result = run(["--json", "config", ...args], input);
	expect(result.stderr).toBe("");
	const receipt = JSON.parse(result.stdout);
	const path = args[0] === "global" ? args.slice(0, 2) : args.slice(0, 1);
	expect(receipt.command).toBe(`config ${path.join(" ")}`);
	expect(receipt.ok).toBe(result.code === 0);
	return receipt;
}

const exportTo = (path: string) => config(["global", "export", "--out", path]);
const apply = (revision: number, input: string | Uint8Array) =>
	config(["global", "apply", "-", "--if-revision", String(revision)], input);

test("reads only explicit settings, distinguishes false from missing and never echoes secrets", () => {
	expect(config(["global", "show"]).data).toEqual({
		revision: 0,
		settings: {},
	});
	expect(config(["global", "get", "browser.headed"]).data).toEqual({
		revision: 0,
		key: "browser.headed",
		configured: false,
	});
	expect(storage().settings(root).read()).toBeNull();
	const secret = "private-test-value";
	setSettings(root, {
		browser: {
			headed: false,
			proxy: { server: "http://test", password: secret },
		},
		session: { startUrl: `https://test/?key=${secret}` },
		login: { check: secret },
		plugins: [{ id: "headers", options: { key: secret } }],
	});
	const hidden = { configured: true };
	expect(config(["global", "show"]).data).toEqual({
		revision: 1,
		settings: {
			browser: { headed: false, proxy: hidden },
			session: { startUrl: hidden },
			login: hidden,
			plugins: hidden,
		},
	});
	expect(config(["global", "get", "browser.headed"]).data).toEqual({
		revision: 1,
		key: "browser.headed",
		configured: true,
		value: false,
	});
	expect(config(["global", "get", "browser.proxy"]).data).toEqual({
		revision: 1,
		key: "browser.proxy",
		configured: true,
	});
	expect(run(["config", "global", "get", "browser.headed"]).stdout).toBe(
		"false\n",
	);
}, 15000);

test("edits one setting at a time and keeps export/apply revision checks", () => {
	const key = "commands.timeout";
	const set = ["global", "set", `${key}=45s`];
	const unset = ["global", "unset", key];
	expect(config(unset).data).toEqual({ revision: 0, key, changed: false });
	expect(config(set).data).toEqual({ revision: 1, key, changed: true });
	expect(run(["config", "global", "get", key]).stdout).toBe("45s\n");
	expect(config(set).data).toEqual({ revision: 1, key, changed: false });
	expect(
		config(["global", "set", "session.maxConcurrentInstances=3"]).data.revision,
	).toBe(2);
	expect(config(["global", "set", "browser.headed=false"]).data.revision).toBe(
		3,
	);
	expect(config(unset).data).toEqual({ revision: 4, key, changed: true });
	expect(config(unset).data).toEqual({ revision: 4, key, changed: false });
	expect(apply(1, "{}").error.code).toBe("STORAGE_CONFLICT");
	expect(config(["global", "show"]).data).toEqual({
		revision: 4,
		settings: {
			session: { maxConcurrentInstances: 3 },
			browser: { headed: false },
		},
	});
}, 20000);

test("sets structured fields as a unit and accepts private values from stdin", () => {
	const plugins = [{ id: "demo", options: { secret: "private-test-value" } }];
	const url = "https://example.org/?q=private-test-value&x=y";
	expect(
		config(["global", "set", "plugins=-"], `${JSON.stringify(plugins)}\n`).data
			.revision,
	).toBe(1);
	expect(
		config(["global", "set", `session.startUrl=${url}`]).data.revision,
	).toBe(2);
	expect(
		config(["global", "set", 'browser.args=["--lang=en"]']).data.revision,
	).toBe(3);
	expect(
		Bun.JSONC.parse(storage().settings(root).read()?.source ?? ""),
	).toEqual({
		plugins,
		session: { startUrl: url },
		browser: { args: ["--lang=en"] },
	});
	expect(config(["global", "get", "plugins"]).data).toEqual({
		key: "plugins",
		revision: 3,
		configured: true,
	});
}, 15000);

test("rejects unknown keys, subfields, malformed assignments and invalid values without saving", () => {
	setSettings(root, { language: "zh-CN" });
	for (const [action, input] of [
		["set", "commands.timeout"],
		["set", "language="],
		["set", "commands.timeout=private-test-value"],
		["get", "plugins.0.options"],
		["unset", "browser"],
		["set", "__proto__.language=en"],
		["get", "show"],
		["set", "browser.headed=1"],
		["set", 'plugins=[{"id":"private-test-value"},'],
	]) {
		const result = config(["global", action, input]);
		expect(result.ok).toBe(false);
		expect(result.error.message).toMatch(/[\u4e00-\u9fff]/);
	}
	expect(storage().settings(root).read()).toEqual({
		source: '{"language":"zh-CN"}',
		revision: 1,
	});
}, 20000);

test("exports a private full source with an edit revision and refuses stale writers", async () => {
	const path = join(directory, "apply");
	expect(exportTo("apply").data).toEqual({ path, revision: 0 });
	expect(await Bun.file(path).text()).toBe("{}");
	expect((await stat(path)).mode & 0o777).toBe(0o600);
	expect(storage().settings(root).read()).toBeNull();
	const source =
		'\uFEFF// private-test-value\r\n{\n"language":"zh-CN", "plugins": [], "browser":{"args":[]}, "login":{"check":"./check.ts","input":{"key":"private-test-value //,} /*x*/", "other":null}}, /* edited */ }\n';
	await Bun.write(path, source);
	expect(
		config(["global", "apply", "apply", "--if-revision", "0"]).data,
	).toEqual({ revision: 1 });
	expect(apply(0, "{}").error.code).toBe("STORAGE_CONFLICT");
	const second = join(directory, "out.jsonc");
	expect(exportTo(second).data).toEqual({ path: second, revision: 1 });
	expect(await Bun.file(second).bytes()).toEqual(
		new TextEncoder().encode(source),
	);
	expect((await stat(second)).mode & 0o777).toBe(0o600);
	expect(apply(1, "{}\n// remove all settings").data).toEqual({ revision: 2 });
	expect(storage().settings(root).read()).toEqual({
		source: "{}\n// remove all settings",
		revision: 2,
	});
}, 15000);

test("invalid global input discloses no values and never commits partial data", () => {
	setSettings(root, { language: "zh-CN" });
	for (const input of [
		'{"private-test-value":1}',
		'{"language":"private-test-value"}',
		"{} private-test-value",
		new Uint8Array([123, 125, 47, 47, 255]),
	]) {
		const { error } = apply(1, input);
		expect(error.code).toBe("INVALID_CONFIG");
		expect(error.message).toMatch(/[\u4e00-\u9fff]/);
	}
	expect(storage().settings(root).read()).toEqual({
		source: '{"language":"zh-CN"}',
		revision: 1,
	});
}, 15000);

test("session configuration keeps the JSON-only file and standard input contract", async () => {
	const source = '{"browser":{"args":[]},"plugins":[]}';
	const path = join(directory, "session-input.json");
	await Bun.write(path, source);
	const stdin = ["validate", "-"];
	const file = config(["validate", path]);
	expect(file.data.valid).toBe(true);
	expect(config(stdin, source).data).toEqual(file.data);
	for (const input of ["{} // comment", '{"language":"zh-CN"}'])
		expect(config(stdin, input).error.code).toBe("INVALID_CONFIG");
	expect(storage().settings(root).read()).toBeNull();
}, 15000);

test("validate expects one file or stdin and rejects the old option", async () => {
	const validate = createConfigProgram(true).find(
		(command) => command.name === "config validate",
	);
	for (const args of [[], ["one.json", "two.json"], ["--config", "one.json"]])
		await expect(validate?.execute(args)).rejects.toMatchObject({
			code: "INVALID_ARGUMENTS",
		});
});

test("does not overwrite files, follow symlinks or create managed files through aliases", async () => {
	const existing = join(directory, "existing");
	await Bun.write(existing, "keep");
	const missing = join(directory, "missing");
	const link = join(directory, "link");
	await symlink(missing, link);
	for (const out of [existing, link])
		expect(exportTo(out).error.code).toBe("OUTPUT_EXISTS");
	expect(await Bun.file(existing).text()).toBe("keep");
	expect(await Bun.file(missing).exists()).toBe(false);
	await mkdir(root, { mode: 0o700 });
	const alias = join(directory, "alias");
	await symlink(root, alias);
	const store = storage().settings(root);
	for (const out of [
		store.location,
		...["-journal", "-wal", "-shm"].map(
			(suffix) => storage().settings(alias).location + suffix,
		),
	]) {
		expect(exportTo(out).error.code).toBe("INVALID_ARGUMENTS");
		expect(await Bun.file(out).exists()).toBe(false);
	}
	expect(store.read()).toBeNull();
}, 15000);

test("global export and apply require a unique output and an explicit safe revision", async () => {
	const [backup, replace] = ["config global export", "config global apply"].map(
		(name) => createConfigProgram(true).find((item) => item.name === name),
	);
	const output = ["--out", join(directory, "file")];
	const input = ["export"];
	for (const args of [
		[],
		["--out", "-"],
		["--global", ...output],
		["--no-global", ...output],
		["--global=false", ...output],
		[...output, ...output],
		[...output, "extra"],
	])
		await expect(backup?.execute(args)).rejects.toMatchObject({
			code: "INVALID_ARGUMENTS",
		});
	for (const args of [
		input,
		["--if-revision", "1"],
		["--config", ...input, "--if-revision", "0"],
		[...input, "--if-revision", "0", "--global"],
		[...input, ...input, "--if-revision", "0"],
		[...input, "--if-revision", "0", "--ifRevision", "1"],
		[...input, "--if-revision", "0", "extra"],
		...["-1", "1.5", "1e2", "9007199254740992"].map((n) => [
			...input,
			"--if-revision",
			n,
		]),
	])
		await expect(replace?.execute(args)).rejects.toMatchObject({
			code: "INVALID_ARGUMENTS",
		});
});

test("global actions accept only their declared operands and cannot target a session", async () => {
	for (const action of ["show", "get", "set", "unset"]) {
		const command = createConfigProgram(true).find(
			(item) => item.name === `config global ${action}`,
		);
		const operands =
			action === "show" ? [] : [action === "set" ? "language=en" : "language"];
		for (const args of [
			["--global", ...operands],
			[...operands, "extra"],
			...(operands.length ? [[]] : []),
		])
			await expect(command?.execute(args)).rejects.toMatchObject({
				code: "INVALID_ARGUMENTS",
			});
		await expect(
			command?.execute(operands, { session: "qa" }),
		).rejects.toMatchObject({ code: "INVALID_ARGUMENTS" });
	}
});

test("config global is a group and only accepts the scoped path", () => {
	const bare = run(["--json", "config", "global"]);
	expect(bare.code).toBe(2);
	expect(JSON.parse(bare.stdout)).toMatchObject({
		command: "config global",
		error: {
			code: "INVALID_ARGUMENTS",
			message: expect.stringContaining("boathook help config global"),
		},
	});
	const typo = run([
		"--json",
		"config",
		"global",
		"sset",
		"login=private-test-value",
	]);
	expect(JSON.parse(typo.stdout)).toMatchObject({
		command: "config global",
		error: {
			code: "COMMAND_NOT_FOUND",
			message: expect.stringContaining("boathook help config global"),
		},
	});
	const old = run(["--json", "config", "set", "--global", "language=zh-CN"]);
	expect(old.code).toBe(2);
	expect(JSON.parse(old.stdout).error.code).toBe("COMMAND_NOT_FOUND");
	expect(storage().settings(root).read()).toBeNull();
}, 15000);

test("explains single settings in both languages and keeps --json independent of language", () => {
	expect(run(["help", "config", "global", "set"]).stdout).toContain("KEY=-");
	expect(config(["global", "set", "language=zh-CN"]).data.changed).toBe(true);
	const help = run(["help", "config", "global"]).stdout;
	for (const action of ["set", "get", "show", "unset"])
		expect(help).toContain(`config global ${action}`);
	expect(help).toContain("标准输入");
	expect(help).not.toContain("--global");
	expect(help).not.toContain("config inspect");
	expect(run(["config", "global", "get", "browser.headed"]).stdout).toContain(
		"未设置",
	);
	expect(config(["global", "get", "language"]).data.value).toBe("zh-CN");
}, 15000);

test("publishes global commands in localized help, JSON discovery and completion", () => {
	expect(run(["help", "config", "global", "export"]).stdout).toContain(
		"including secrets",
	);
	setSettings(root, { language: "zh-CN" });
	const help = run(["help", "config", "global", "apply"]).stdout;
	expect(help).toContain("替换全部全局配置");
	expect(help).toContain("config global apply FILE|- --if-revision N");
	expect(help).not.toContain("--config");
	const discovery = JSON.parse(run(["--json", "--llms-full"]).stdout);
	const groups = run(["--boathook-complete", "bash", "config", ""])
		.stdout.trim()
		.split("\n")
		.sort();
	expect(groups).toEqual(["global", "inspect", "validate"]);
	const actions = run(["--boathook-complete", "bash", "config", "global", ""])
		.stdout.trim()
		.split("\n")
		.sort();
	expect(actions).toEqual(["apply", "export", "get", "set", "show", "unset"]);
	for (const [action, flags] of [
		["show", []],
		["get", []],
		["set", []],
		["unset", []],
		["export", ["--out"]],
		["apply", ["--if-revision"]],
	] as const) {
		expect(discovery.data.commands).toContainEqual(
			expect.objectContaining({
				name: `config global ${action}`,
				flags: [...flags],
			}),
		);
		if (!flags.length) continue;
		const suggestions = run([
			"--boathook-complete",
			"bash",
			"config",
			"global",
			action,
			"--",
		]).stdout;
		for (const flag of flags) expect(suggestions).toContain(flag);
		expect(suggestions).not.toContain("--config");
	}
	expect(
		run(["config", "global", "apply", "-", "--if-revision", "1"], "{}").stdout,
	).toContain("修订号为 2");
	expect(
		run(["config", "global", "export", "--out", "private.jsonc"]).stdout,
	).toContain("revision 2");
}, 20000);

function install(...args: string[]) {
	return run(args, undefined, installer);
}

function activate(version = "new") {
	return install(
		"activate",
		join(bin, "boathook"),
		join(root, "releases", version, "bin", "boathook"),
	);
}

test("only a fresh activation initializes settings, and relinking preserves the exact edited document", async () => {
	const store = storage().settings(root);
	expect(install("inspect").code).toBe(0);
	expect(store.read()).toBeNull();
	const fresh = activate();
	expect(fresh.code, fresh.stderr).toBe(0);
	const initial = store.read();
	if (!initial) throw new Error("Missing initial settings");
	expect(initial.revision).toBe(1);
	expect(initial.source).toContain("//");
	expect(Bun.JSONC.parse(initial.source)).toEqual({
		language: "en",
		browser: { args: ["--disable-features=LocalNetworkAccessChecks"] },
		session: { stopIfIdleFor: "1d", deleteIfIdleFor: "7d" },
	});
	const source = initial.source
		.replace('"en"', '"zh-CN"')
		.replace('"deleteIfIdleFor"', '// "deleteIfIdleFor"');
	setSettings(root, source);
	expect(install("language").stdout.trim()).toBe("zh-CN");
	expect(activate("next").code).toBe(0);
	expect(store.read()).toEqual({ source, revision: 2 });
	expect(await readlink(join(bin, "boathook"))).toBe(
		join(root, "releases", "next", "bin", "boathook"),
	);
}, 15000);

test("an existing session directory or command entry never opts into automatic deletion", async () => {
	const sessions = join(root, "sessions");
	await mkdir(sessions, { recursive: true });
	expect(activate().code).toBe(0);
	expect(storage().settings(root).read()).toBeNull();
	await rm(sessions, { recursive: true });
	expect(activate("next").code).toBe(0);
	expect(storage().settings(root).read()).toBeNull();
}, 10000);

test.each([
	"legacy",
	"damaged",
	"invalid",
])("%s settings block installation before switching the entry", async (kind) => {
	await mkdir(bin);
	const entry = join(bin, "boathook");
	const previous = join(root, "releases", "previous", "bin", "boathook");
	await symlink(previous, entry);
	const store = storage().settings(root);
	const path = kind === "legacy" ? join(root, "config.json") : store.location;
	if (kind === "invalid")
		setSettings(root, '{"language":"private-test-value"}');
	else {
		await mkdir(root, { mode: 0o700 });
		await Bun.write(path, "private-test-value", { mode: 0o600 });
	}
	const before = await Bun.file(path).bytes();
	expect(activate().code).toBe(1);
	expect(await readlink(entry)).toBe(previous);
	expect(await Bun.file(path).bytes()).toEqual(before);
	if (kind === "legacy")
		expect(await Bun.file(store.location).exists()).toBe(false);
});
