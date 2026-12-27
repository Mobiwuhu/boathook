import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	linkSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withLanguage } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import type { SessionRecord } from "../../packages/core/src/session/store.ts";
import type { TabSnapshot } from "../../packages/core/src/session/tab-state.ts";
import { sqliteStorage as storage } from "../../packages/core/src/storage/sqlite.ts";

let root: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "boathook-sqlite-"));
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

function record(name: string): SessionRecord {
	return {
		name,
		config: {
			projectDir: root,
			revision: "config-version",
			plugins: [],
			defaulted: [],
			overrides: { fields: [], plugins: [] },
		},
	};
}
const tabs: TabSnapshot = {
	version: 2,
	activeTabId: "t-1",
	tabs: [{ id: "t-1", name: "editor", url: "about:blank" }],
};
const empty: TabSnapshot = { version: 2, tabs: [] };
const when = "2026-11-01T05:59:59.999Z";
function failure(run: () => unknown, code = "STORAGE_UNAVAILABLE") {
	try {
		run();
	} catch (error) {
		expect(error).toBeInstanceOf(CommandError);
		expect(error).toMatchObject({ code });
		return (error as CommandError).message;
	}
	throw new Error(`Expected ${code}`);
}

function corrupt(path: string, sql: string) {
	const database = new Database(path, { create: false, readwrite: true });
	try {
		database.run(sql);
	} finally {
		database.close();
	}
}

test("a location is inert, raw JSONC survives a round trip and revision zero only creates", () => {
	const dir = join(root, "new");
	const first = storage.settings(dir);
	const second = storage.settings(dir);
	expect(first.location).toBe(join(dir, "settings.sqlite"));
	expect(first.read()).toBeNull();
	failure(() => first.replace("{}", 1), "STORAGE_CONFLICT");
	expect(existsSync(dir)).toBe(false);
	const source = '// 保留注释 🛶\r\n{ "plugins": [], }\r\n';
	expect(first.replace(source, 0)).toBe(1);
	expect(second.read()).toEqual({ revision: 1, source });
	failure(() => second.replace("{}", 0), "STORAGE_CONFLICT");
	const changed = `/* same settings */${source}`;
	expect(first.replace(changed, 1)).toBe(2);
	failure(() => second.replace(source, 1), "STORAGE_CONFLICT");
	expect(second.read()).toEqual({ revision: 2, source: changed });
	expect(statSync(dir).mode & 0o777).toBe(0o700);
	expect(statSync(first.location).mode & 0o777).toBe(0o600);
	expect(readdirSync(dir)).toEqual(["settings.sqlite"]);
	expect(readFileSync(first.location).subarray(0, 15).toString()).toBe(
		"SQLite format 3",
	);
});

test("claims, configuration changes, checkpoints, resets and publications fence the right writers", () => {
	const dir = join(root, "sessions", "one");
	const s = storage.session(dir);
	expect(s.location).toBe(join(dir, "state.sqlite"));
	expect(s.read()).toBeNull();
	const first = s.publish(null, record("one"), tabs);
	failure(() => s.publish(null, record("other"), empty), "STORAGE_CONFLICT");
	s.saveUsage(first, when);
	const claimed = s.claim(first);
	expect(s.read()).toEqual({
		revision: claimed,
		record: record("one"),
		tabs,
		lastUsedAt: null,
	});
	s.checkpoint(claimed, empty);
	s.saveUsage(claimed, when);
	const replaced = s.replace(claimed, record("two"));
	expect(s.read()).toEqual({
		revision: replaced,
		record: record("two"),
		tabs: empty,
		lastUsedAt: when,
	});
	s.checkpoint(replaced, tabs);
	const reset = s.reset(replaced, record("three"), when);
	expect(s.read()).toEqual({
		revision: reset,
		record: record("three"),
		tabs: null,
		lastUsedAt: when,
	});
	const published = s.publish(reset, record("four"), tabs);
	expect(new Set([first, claimed, replaced, reset, published]).size).toBe(5);
	for (const stale of [first, claimed, replaced, reset]) {
		failure(() => s.claim(stale), "STORAGE_CONFLICT");
		failure(() => s.checkpoint(stale, empty), "STORAGE_CONFLICT");
		failure(() => s.saveUsage(stale, when), "STORAGE_CONFLICT");
		failure(() => s.replace(stale, record("bad")), "STORAGE_CONFLICT");
		failure(() => s.reset(stale, record("bad"), when), "STORAGE_CONFLICT");
		failure(() => s.publish(stale, record("bad"), empty), "STORAGE_CONFLICT");
	}
	expect(storage.session(dir).read()).toEqual({
		revision: published,
		record: record("four"),
		tabs,
		lastUsedAt: null,
	});
	expect(statSync(dir).mode & 0o777).toBe(0o700);
	expect(statSync(s.location).mode & 0o777).toBe(0o600);
	expect(readdirSync(dir)).toEqual(["state.sqlite"]);
});

test("an old instance cannot recreate a missing database or touch a re-created namesake", () => {
	const dir = join(root, "session");
	const old = storage.session(dir);
	const revision = old.publish(null, record("old"), tabs);
	rmSync(old.location);
	for (const run of [
		() => old.saveUsage(revision, when),
		() => old.checkpoint(revision, empty),
		() => old.claim(revision),
		() => old.reset(revision, record("old"), when),
		() => old.replace(revision, record("old")),
		() => old.publish(revision, record("old"), empty),
	]) {
		failure(run, "STORAGE_CONFLICT");
		expect(existsSync(old.location)).toBe(false);
	}
	rmSync(dir, { recursive: true });
	const fresh = storage.session(dir);
	const current = fresh.publish(null, record("new"), empty);
	expect(current).not.toBe(revision);
	failure(() => old.checkpoint(revision, tabs), "STORAGE_CONFLICT");
	failure(() => old.saveUsage(revision, when), "STORAGE_CONFLICT");
	expect(fresh.read()).toEqual({
		revision: current,
		record: record("new"),
		tabs: empty,
		lastUsedAt: null,
	});
});

test("concurrent processes publish one complete first row and fence stale updates", async () => {
	const adapter = new URL(
		"../../packages/core/src/storage/sqlite.ts",
		import.meta.url,
	);
	const script = `
		const {sqliteStorage} = await import(process.argv[1]);
		const {root, record, tabs, expected} = JSON.parse(process.argv[2]);
		const settings = sqliteStorage.settings(root);
		const session = sqliteStorage.session(root + "/session");
		function attempt(run) {
			try { return run(); } catch (error) { return error.code; }
		}
		await new Promise(resolve => {
			process.once("message", resolve);
			process.send("ready");
		});
		process.disconnect();
		const revision = attempt(() => settings.replace(JSON.stringify(record), expected ? 1 : 0));
		const published = attempt(() => session.publish(expected, record, tabs));
		console.log(JSON.stringify({ revision, published }));
	`;
	const state = join(root, "state");
	const settings = storage.settings(state);
	const session = storage.session(join(state, "session"));
	for (const next of [1, 2]) {
		const expected = session.read()?.revision ?? null;
		const writers = ["one", "two", "three"].map((name) => {
			const ready = Promise.withResolvers<void>();
			const input = {
				root: state,
				record: record(name),
				tabs: { ...tabs, tabs: [{ id: "t-1", name, url: "about:blank" }] },
				expected,
			};
			const child = Bun.spawn(
				[process.execPath, "-e", script, adapter.href, JSON.stringify(input)],
				{
					env: { ...process.env, HOME: root, BOATHOOK_STATE_DIR: state },
					ipc: () => ready.resolve(),
					stdout: "pipe",
					stderr: "inherit",
				},
			);
			return {
				child,
				input,
				ready: Promise.race([ready.promise, child.exited]),
			};
		});
		try {
			await Promise.all(writers.map((writer) => writer.ready));
			for (const { child } of writers) child.send("go");
			const results = await Promise.all(
				writers.map(async ({ child, input }) => {
					const result = (await new Response(child.stdout).json()) as {
						revision: number | string;
						published: string;
					};
					expect(await child.exited).toBe(0);
					return { ...result, ...input };
				}),
			);
			const saved = session.read();
			const globalWinner = results.find((r) => r.revision === next);
			const sessionWinner = results.find(
				(r) => r.published === saved?.revision,
			);
			expect(globalWinner).toBeDefined();
			expect(sessionWinner).toBeDefined();
			// Only the second round contends on a live SQLite writer lock.
			const refused = (value: string | number) =>
				value === "STORAGE_CONFLICT" ||
				(next === 2 && value === "STORAGE_BUSY");
			expect(results.filter((r) => refused(r.revision))).toHaveLength(2);
			expect(results.filter((r) => refused(r.published))).toHaveLength(2);
			expect(settings.read()).toEqual({
				source: JSON.stringify(globalWinner?.record),
				revision: next,
			});
			expect(saved).toMatchObject({
				record: sessionWinner?.record,
				tabs: sessionWinner?.tabs,
				lastUsedAt: null,
			});
		} finally {
			for (const { child } of writers)
				if (child.exitCode === null) child.kill();
			await Promise.all(writers.map((w) => w.child.exited));
		}
	}
	expect(readdirSync(state).sort()).toEqual(["session", "settings.sqlite"]);
	expect(readdirSync(join(state, "session"))).toEqual(["state.sqlite"]);
});

test("a client reading during checkpoint sync sees the committed tabs", async () => {
	const session = storage.session(root);
	const revision = session.publish(null, record("one"), tabs);
	const adapter = new URL(
		"../../packages/core/src/storage/sqlite.ts",
		import.meta.url,
	);
	// Model a slow disk flush after SQLite has taken the exclusive lock.
	// The reader must observe a complete new snapshot without replaying a CLI action.
	using writer = new Database(session.location);
	writer.run("BEGIN EXCLUSIVE");
	writer.run("UPDATE session SET tabs = ?", [JSON.stringify(empty)]);
	const entering = Promise.withResolvers<void>();
	const reader = Bun.spawn(
		[
			process.execPath,
			"-e",
			`const {sqliteStorage} = await import(process.argv[1]);
			const s = sqliteStorage.session(process.argv[2]);
			process.send('reading');
			try { console.log(JSON.stringify(s.read())); }
			catch (error) { console.log(JSON.stringify({code: error.code})); }
			finally { process.disconnect(); }`,
			adapter.href,
			root,
		],
		{
			env: { ...process.env, HOME: root, BOATHOOK_STATE_DIR: root },
			ipc: () => entering.resolve(),
			stdout: "pipe",
			stderr: "inherit",
		},
	);
	try {
		await Promise.race([entering.promise, reader.exited]);
		await Bun.sleep(90);
		writer.run("COMMIT");
		expect(await reader.exited).toBe(0);
		expect(await new Response(reader.stdout).json()).toEqual({
			revision,
			record: record("one"),
			tabs: empty,
			lastUsedAt: null,
		});
	} finally {
		if (reader.exitCode === null) reader.kill();
		await reader.exited;
	}
});

test("a blocked commit rolls back and never blocks another session or the global settings", () => {
	const s = storage.session(join(root, "one"));
	const revision = s.publish(null, record("one"), tabs);
	s.saveUsage(revision, when);
	const before = s.read();
	if (!before) throw new Error("Expected a published session");
	const reader = new Database(s.location);
	try {
		reader.run("BEGIN; SELECT * FROM session");
		failure(
			() => s.publish(revision, record("changed"), empty),
			"STORAGE_BUSY",
		);
		expect(s.read()).toEqual(before);
		reader.run("ROLLBACK; BEGIN IMMEDIATE");
		failure(() => s.saveUsage(revision, when), "STORAGE_BUSY");
		expect(storage.settings(root).replace("{}", 0)).toBe(1);
		const other = storage.session(join(root, "two"));
		other.publish(null, record("two"), empty);
		expect(other.read()?.record).toEqual(record("two"));
		reader.run("ROLLBACK; BEGIN EXCLUSIVE");
		failure(() => s.read(), "STORAGE_BUSY");
	} finally {
		reader.close();
	}
	expect(s.read()).toEqual(before);
	s.checkpoint(revision, empty);
	expect(s.read()).toEqual({ ...before, tabs: empty });
});

test("a process killed after spilling pages recovers the last complete publication", async () => {
	const s = storage.session(join(root, "session"));
	const revision = s.publish(null, record("safe"), tabs);
	s.saveUsage(revision, when);
	const before = s.read();
	const size = statSync(s.location).size;
	const script = `
		import { Database } from "bun:sqlite";
		const db = new Database(process.argv[1], {readwrite: true, create: false});
		db.run("PRAGMA cache_size=2; PRAGMA cache_spill=1; PRAGMA synchronous=FULL; BEGIN IMMEDIATE");
		db.run("UPDATE session SET record=hex(zeroblob(262144)), tabs=NULL, lastUsedAt=NULL");
		process.kill(process.pid, "SIGKILL");
	`;
	const child = Bun.spawn([process.execPath, "-e", script, s.location], {
		env: { ...process.env, HOME: root, BOATHOOK_STATE_DIR: root },
		stderr: "inherit",
	});
	await child.exited;
	expect(child.signalCode).toBe("SIGKILL");
	expect(statSync(s.location).size).toBeGreaterThan(size);
	expect(existsSync(`${s.location}-journal`)).toBe(true);
	expect(s.read()).toEqual(before);
	expect(statSync(s.location).size).toBe(size);
	expect(existsSync(`${s.location}-journal`)).toBe(false);
});

test("a failed first publication leaves no placeholder, and errors never print the payload", () => {
	// Force a NOT NULL failure after the new database has been staged.
	const settings = storage.settings(root);
	failure(() => settings.replace(null as never, 0));
	expect(readdirSync(root)).toEqual([]);
	expect(settings.read()).toBeNull();
	const dir = join(root, "s");
	const s = storage.session(dir);
	const secret = "hidden-marker-123";
	const bad = {
		...record("s"),
		toJSON() {
			throw new CommandError("PRIVATE", secret);
		},
	};
	const message = failure(() => s.publish(null, bad, empty));
	expect(message).not.toContain(secret);
	expect(existsSync(s.location)).toBe(false);
	expect(s.read()).toBeNull();
	const revision = s.publish(null, record("s"), tabs);
	const invalidTabs = { ...tabs, toJSON: () => undefined };
	failure(() => s.checkpoint(revision, invalidTabs));
	expect(s.read()).toEqual({
		revision,
		record: record("s"),
		tabs,
		lastUsedAt: null,
	});
});

test.each([
	"config.json",
	"session.json",
])("legacy %s is never ignored or overwritten", (file) => {
	const old = join(root, file);
	const s =
		file === "config.json" ? storage.settings(root) : storage.session(root);
	const write = () =>
		"publish" in s ? s.publish(null, record("s"), empty) : s.replace("{}", 0);
	writeFileSync(old, '{"secret":1}');
	failure(() => s.read());
	failure(write);
	expect(existsSync(s.location)).toBe(false);
	expect(readFileSync(old, "utf8")).toBe('{"secret":1}');
	rmSync(old);
	write();
	writeFileSync(old, "{}");
	failure(() => s.read());
	failure(write);
});

test.each([
	"",
	"not a database",
])("damaged settings are not reinitialized (%s)", (contents) => {
	const s = storage.settings(root);
	writeFileSync(s.location, contents, { mode: 0o600 });
	const message = withLanguage("zh-CN", () => failure(() => s.read()));
	expect(message).toContain("数据库");
	expect(message).not.toContain(root);
	failure(() => s.replace("{}", 0));
	expect(readFileSync(s.location, "utf8")).toBe(contents);
});

test("settings revision overflow fails without replacing the last good source", () => {
	const s = storage.settings(root);
	s.replace("{}", 0);
	corrupt(s.location, "UPDATE settings SET revision=9007199254740991");
	failure(() => s.replace("discard", Number.MAX_SAFE_INTEGER));
	expect(s.read()).toEqual({ source: "{}", revision: Number.MAX_SAFE_INTEGER });
});

test.each([
	"PRAGMA user_version=2",
	"UPDATE session SET revision='00000000-0000-0000-0000-000000000000'",
	"DROP TABLE session",
	"DELETE FROM session",
	"CREATE TABLE unknown (note TEXT)",
	"CREATE TRIGGER bad AFTER UPDATE ON session BEGIN SELECT 1; END",
	"UPDATE session SET record = 'private-not-JSON'",
	"UPDATE session SET tabs = 'private-not-JSON'",
])("unknown or malformed session stays untouched after %s", (sql) => {
	const s = storage.session(root);
	const revision = s.publish(null, record("one"), tabs);
	corrupt(s.location, sql);
	const before = readFileSync(s.location);
	const message = failure(() => s.read());
	expect(message).not.toContain("private-not-JSON");
	expect(message).not.toContain(root);
	expect(message).not.toContain("SELECT");
	failure(() => s.publish(revision, record("new"), empty));
	failure(() => s.publish(null, record("new"), empty));
	expect(readFileSync(s.location)).toEqual(before);
});

test("a valid database for the other aggregate is refused", () => {
	const s = storage.settings(root);
	const session = storage.session(root);
	s.replace("{}", 0);
	copyFileSync(s.location, session.location);
	failure(() => session.read());
	failure(() => session.publish(null, record("bad"), empty));
	expect(s.read()).toEqual({ source: "{}", revision: 1 });
});

test("a foreign WAL database is refused without changing its journal mode", () => {
	const s = storage.settings(root);
	s.replace("{}", 0);
	corrupt(s.location, "PRAGMA journal_mode=WAL");
	const before = readFileSync(s.location);
	const files = readdirSync(root).sort();
	failure(() => s.read());
	failure(() => s.replace("discard", 1));
	expect(readFileSync(s.location)).toEqual(before);
	expect(readdirSync(root).sort()).toEqual(files);
});

test("well-formed JSON is handed to the domain for validation", () => {
	const s = storage.session(root);
	const revision = s.publish(null, record("one"), tabs);
	corrupt(s.location, "UPDATE session SET record = '[1]', tabs = '{}'");
	expect(s.read()).toEqual({
		revision,
		record: [1],
		tabs: {},
		lastUsedAt: null,
	});
});

test.each([
	"",
	"-journal",
	"-wal",
	"-shm",
])("rejects links in the database or sidecar path %s", (suffix) => {
	const s = storage.settings(root);
	if (suffix) s.replace("{}", 0);
	const target = join(root, "target");
	writeFileSync(target, "private", { mode: 0o600 });
	symlinkSync(target, s.location + suffix);
	failure(() => s.read());
	failure(() => s.replace("{}", suffix ? 1 : 0));
	expect(readFileSync(target, "utf8")).toBe("private");
});

test("rejects hard links, writable-by-others state and redirected directories", () => {
	const dir = join(root, "real");
	const s = storage.settings(dir);
	s.replace("{}", 0);
	const link = join(root, "link");
	linkSync(s.location, link);
	failure(() => s.read());
	failure(() => s.replace("new", 1));
	rmSync(link);
	chmodSync(s.location, 0o644);
	failure(() => s.read());
	chmodSync(s.location, 0o600);
	chmodSync(dir, 0o755);
	failure(() => s.read());
	chmodSync(dir, 0o700);
	symlinkSync(dir, link);
	failure(() => storage.settings(link).read());
	failure(() => storage.settings(link).replace("new", 1));
	failure(() =>
		storage
			.session(join(link, "sessions", "s"))
			.publish(null, record("bad"), tabs),
	);
	expect(existsSync(join(dir, "sessions"))).toBe(false);
	expect(s.read()).toEqual({ source: "{}", revision: 1 });
});
