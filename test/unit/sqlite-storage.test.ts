import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import {
	chmodSync,
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import * as os from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withLanguage } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import type { SessionRecord } from "../../packages/core/src/session/store.ts";
import type { TabSnapshot } from "../../packages/core/src/session/tab-state.ts";
import { database } from "../../packages/core/src/storage/sqlite/database.ts";
import {
	schema,
	sqliteStorage as storage,
} from "../../packages/core/src/storage/sqlite.ts";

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
	expect(first.location).toBe(join(dir, "boathook.db"));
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
	expect(readdirSync(dir)).toEqual(["boathook.db"]);
	expect(readFileSync(first.location).subarray(0, 15).toString()).toBe(
		"SQLite format 3",
	);
});

test("claims, configuration changes, checkpoints, resets and publications fence the right writers", () => {
	const dir = root;
	const s = storage.session(dir, "one");
	expect(s.location).toBe(join(dir, "boathook.db"));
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
	expect(storage.session(dir, "one").read()).toEqual({
		revision: published,
		record: record("four"),
		tabs,
		lastUsedAt: null,
	});
	expect(statSync(dir).mode & 0o777).toBe(0o700);
	expect(statSync(s.location).mode & 0o777).toBe(0o600);
	expect(readdirSync(dir)).toEqual(["boathook.db"]);
});

test("an old instance cannot recreate a missing database or touch a re-created namesake", () => {
	const dir = join(root, "session");
	const old = storage.session(dir, "one");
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
	const fresh = storage.session(dir, "one");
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
		const session = sqliteStorage.session(root,"one");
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
	const session = storage.session(state, "one");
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

			const refused = (value: string | number) =>
				value === "STORAGE_CONFLICT" || value === "STORAGE_BUSY";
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
	expect(readdirSync(state).sort()).toEqual(["boathook.db"]);
});

test("a client reading during checkpoint sync sees the committed tabs", async () => {
	const session = storage.session(root, "one");
	const revision = session.publish(null, record("one"), tabs);
	const adapter = new URL(
		"../../packages/core/src/storage/sqlite.ts",
		import.meta.url,
	);
	// Model a slow disk flush after SQLite has taken the exclusive lock.
	// The reader must observe a complete new snapshot without replaying a CLI action.
	using writer = new Database(session.location);
	writer.run("BEGIN EXCLUSIVE");
	writer.run("UPDATE sessions SET tabs = ?", [JSON.stringify(empty)]);
	const entering = Promise.withResolvers<void>();
	const reader = Bun.spawn(
		[
			process.execPath,
			"-e",
			`const {sqliteStorage} = await import(process.argv[1]);
			const s = sqliteStorage.session(process.argv[2],"one");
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

test("session startup and shutdown preserve reservations, tabs and ownership across short lock holds", async () => {
	const session = storage.session(root, "one");
	const instance = {
		id: crypto.randomUUID(),
		pid: process.pid,
		socketPath: "test.sock",
	};
	const pending = { name: "one", ownerPid: process.pid };
	const launch = { ...pending, instance };
	session.reserve(pending);
	// An unrelated writer can block BEGIN IMMEDIATE or the initial mode probe.
	// The holder runs in another process so it can release during a synchronous save.
	async function duringLock<T>(mode: "IMMEDIATE" | "EXCLUSIVE", save: () => T) {
		const locked = Promise.withResolvers<void>();
		const holder = Bun.spawn(
			[
				process.execPath,
				"-e",
				`import { Database } from 'bun:sqlite';
			using db = new Database(process.argv[1]);
			db.run('BEGIN ' + process.argv[2]);
			await new Promise(resolve => {
				process.once('message', resolve);
				process.send('locked');
			});
			await Bun.sleep(150);
			// No data changed. COMMIT could require an exclusive lock while the probe is reading.
			db.run('ROLLBACK');
			process.disconnect();`,
				session.location,
				mode,
			],
			{ ipc: () => locked.resolve(), stderr: "inherit" },
		);
		try {
			await Promise.race([locked.promise, holder.exited]);
			expect(holder.exitCode).toBeNull();
			holder.send("saving");
			return save();
		} finally {
			expect(await holder.exited).toBe(0);
		}
	}
	await duringLock("IMMEDIATE", () => session.reserve(launch));
	expect(session.reservation()).toEqual(launch);
	await duringLock("EXCLUSIVE", () => session.clearReservation());
	expect(session.reservation()).toBeNull();
	await duringLock("EXCLUSIVE", () => session.reserve(launch));
	await duringLock("IMMEDIATE", () =>
		session.beginStart(null, instance, "a".repeat(64)),
	);
	expect(session.endpoint()).toBeNull();
	const revision = await duringLock("EXCLUSIVE", () =>
		session.publish(null, record("one"), tabs, instance.id),
	);
	expect(session.reservation()).toBeNull();
	expect(session.read()?.tabs).toEqual(tabs);
	await duringLock("IMMEDIATE", () =>
		session.checkpoint(revision, empty, "stop"),
	);
	expect(session.read()?.tabs).toEqual(empty);
	expect(session.endpoint()?.id).toBe(instance.id);
	await duringLock("EXCLUSIVE", () =>
		session.finishStop(instance.id, { revision, lastUsedAt: when }),
	);
	expect(session.endpoint()).toBeNull();
	expect(session.read()).toMatchObject({
		revision,
		tabs: empty,
		lastUsedAt: when,
	});
});

test("a busy lock before admission can clear without replaying the transaction body", () => {
	const settings = storage.settings(root);
	settings.replace("{}", 0);
	const store = database(root, schema);
	const busy = Object.assign(new Error("busy"), { code: "SQLITE_BUSY" });
	// SQLite may return BUSY without invoking its busy handler.
	const run = spyOn(Database.prototype, "run");
	let calls = 0;
	try {
		run.mockImplementationOnce(() => {
			throw busy;
		});
		expect(settings.read()).toEqual({ source: "{}", revision: 1 });
		run.mockImplementationOnce(() => {
			throw busy;
		});
		failure(
			() =>
				store.write(
					false,
					(db) => {
						calls++;
						db.run("UPDATE settings SET revision=revision+1");
						throw busy;
					},
					"start",
				),
			"STORAGE_BUSY",
		);
		expect(calls).toBe(1);
		expect(settings.read()).toEqual({ source: "{}", revision: 1 });
	} finally {
		run.mockRestore();
	}
});

test("a blocked commit rolls back, shared writes fail together and recover after unlock", () => {
	const s = storage.session(root, "one");
	const revision = s.publish(null, record("one"), tabs);
	s.saveUsage(revision, when);
	const before = s.read();
	if (!before) throw new Error("Expected a published session");
	const reader = new Database(s.location);
	try {
		reader.run("BEGIN; SELECT * FROM sessions");
		failure(
			() => s.publish(revision, record("changed"), empty),
			"STORAGE_BUSY",
		);
		expect(s.read()).toEqual(before);
		reader.run("ROLLBACK; BEGIN IMMEDIATE");
		failure(() => s.saveUsage(revision, when), "STORAGE_BUSY");
		failure(() => storage.settings(root).replace("{}", 0), "STORAGE_BUSY");
		const other = storage.session(root, "two");
		failure(
			() => other.reserve({ name: "two", ownerPid: process.pid }),
			"STORAGE_BUSY",
		);
		expect(other.reservation()).toBeNull();
		failure(() => other.publish(null, record("two"), empty), "STORAGE_BUSY");
		expect(other.read()).toBeNull();
		expect(storage.settings(root).read()).toBeNull();
		reader.run("ROLLBACK; BEGIN EXCLUSIVE");
		failure(() => s.read(), "STORAGE_BUSY");
	} finally {
		reader.close();
	}
	expect(s.read()).toEqual(before);
	expect(storage.settings(root).replace("{}", 0)).toBe(1);
	const other = storage.session(root, "two");
	other.publish(null, record("two"), empty);
	expect(other.read()?.record).toEqual(record("two"));
	s.checkpoint(revision, empty);
	expect(s.read()).toEqual({ ...before, tabs: empty });
});

test("a process killed after spilling pages recovers the last complete publication", async () => {
	const s = storage.session(root, "one");
	const revision = s.publish(null, record("safe"), tabs);
	s.saveUsage(revision, when);
	const before = s.read();
	const size = statSync(s.location).size;
	const script = `
		import { Database } from "bun:sqlite";
		const db = new Database(process.argv[1], {readwrite: true, create: false});
		db.run("PRAGMA cache_size=2; PRAGMA cache_spill=1; PRAGMA synchronous=FULL; BEGIN IMMEDIATE");
		db.run("UPDATE sessions SET config=hex(zeroblob(262144)), tabs=NULL, last_used_at=NULL");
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
	const s = storage.session(dir, "one");
	const secret = "hidden-marker-123";
	const bad = {
		...record("s"),
		config: {
			...record("s").config,
			toJSON() {
				throw new CommandError("PRIVATE", secret);
			},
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
	const folder = file === "config.json" ? root : join(root, "sessions", "one");
	mkdirSync(folder, { recursive: true });
	const old = join(folder, file);
	const s =
		file === "config.json"
			? storage.settings(root)
			: storage.session(root, "one");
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
	`PRAGMA user_version=${schema.version + 1}`,
	"UPDATE sessions SET revision='00000000-0000-0000-0000-000000000000'",
	"DROP TABLE sessions",
	"CREATE TABLE unknown (note TEXT)",
	"CREATE TRIGGER bad AFTER UPDATE ON sessions BEGIN SELECT 1; END",
	"UPDATE sessions SET config = 'private-not-JSON'",
	"UPDATE sessions SET tabs = 'private-not-JSON'",
])("unknown or malformed session stays untouched after %s", (sql) => {
	const s = storage.session(root, "one");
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

test("one file owns the four tables, and failed activation cannot publish a partial session", () => {
	const settings = storage.settings(root);
	settings.replace("{}", 0);
	const session = storage.session(root, "first");
	expect(session.location).toBe(settings.location);
	const instance = {
		pid: process.pid,
		id: crypto.randomUUID(),
		socketPath: "test.sock",
	};
	const second = { ...instance, id: crypto.randomUUID() };
	const rows = () => {
		using db = new Database(settings.location, { readonly: true });
		return db
			.query("SELECT key, status, instance_id, session_id FROM session_runtime")
			.all();
	};
	{
		using db = new Database(settings.location, { readonly: true });
		expect(
			db
				.query(
					"SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name",
				)
				.values()
				.flat(),
		).toEqual(["session_runtime", "sessions", "settings", "templates"]);
	}
	expect(session.beginStart(null, instance, "a".repeat(64))).toBeNull();
	expect(rows()).toEqual([
		{
			key: "first",
			status: "starting",
			instance_id: instance.id,
			session_id: null,
		},
	]);
	failure(
		() => session.publish(null, record("first"), tabs, second.id),
		"STORAGE_CONFLICT",
	);
	expect(session.read()).toBeNull();
	const first = session.publish(null, record("first"), tabs, instance.id);
	function id() {
		using db = new Database(settings.location, { readonly: true });
		return db.query("SELECT id FROM sessions").values()[0]?.[0];
	}
	const stable = id();
	expect(stable).toBeString();
	expect(rows()).toEqual([
		{
			key: "first",
			status: "running",
			instance_id: instance.id,
			session_id: stable,
		},
	]);
	const claim = session.beginStart(first, second, "b".repeat(64));
	expect(claim).toBeString();
	session.finishStop(instance.id);
	expect(rows()).toEqual([
		{
			key: "first",
			status: "starting",
			instance_id: second.id,
			session_id: stable,
		},
	]);
	const next = session.publish(claim, record("first"), empty, second.id);
	const running = rows();
	failure(
		() => session.finishStop(second.id, { revision: first, lastUsedAt: when }),
		"STORAGE_CONFLICT",
	);
	expect(rows()).toEqual(running);
	expect(session.read()?.lastUsedAt).toBeNull();
	session.finishStop(second.id, { revision: next, lastUsedAt: when });
	expect(session.read()?.lastUsedAt).toBe(when);
	expect(rows()).toEqual([]);
	const renamed = session.rename(next, "new", "new");
	expect(id()).toBe(stable);
	expect(storage.sessionKeys(root)).toEqual(["new"]);
	failure(() => session.checkpoint(next, tabs), "STORAGE_CONFLICT");
	const moved = storage.session(root, "new");
	expect(moved.read()?.record).toEqual(record("new"));
	moved.remove(renamed);
	expect(moved.read()).toBeNull();
	expect(settings.read()).toEqual({ source: "{}", revision: 1 });
	expect(readdirSync(root)).toEqual(["boathook.db"]);
});

test("a session can be removed and re-created by name without recycling its write access", () => {
	const session = storage.session(root, "one");
	const old = session.publish(null, record("one"), tabs);
	session.remove(old);
	failure(() => session.checkpoint(old, empty), "STORAGE_CONFLICT");
	const fresh = session.publish(null, record("one"), empty);
	failure(() => session.remove(old), "STORAGE_CONFLICT");
	expect(session.read()?.revision).toBe(fresh);
});

test("a template can keep a draft beside the published snapshot without bypassing capacity", () => {
	const templates = storage.templates(root);
	const draft = {
		name: "dev",
		loginSession: "login-dev",
		url: "https://example.test",
	};
	const saved = {
		name: "dev",
		version: crypto.randomUUID(),
		state: "ready" as const,
		savedAt: when,
	};
	templates.saveDraft("d", draft);
	expect(templates.countSaved()).toBe(0);
	expect(templates.read("d")).toEqual({ saved: null, draft });
	expect(templates.publish("d", saved, 1)).toBe(true);
	templates.saveDraft("d", draft, saved.version);
	failure(() => templates.remove("d", saved.version), "STORAGE_CONFLICT");
	expect(templates.read("d")).toEqual({ saved, draft });
	failure(
		() => templates.clearDraft("d", crypto.randomUUID()),
		"STORAGE_CONFLICT",
	);
	templates.clearDraft("d", saved.version);
	const other = { ...saved, name: "other", version: crypto.randomUUID() };
	expect(templates.publish("other", other, 1)).toBe(false);
	const updated = { ...saved, version: crypto.randomUUID() };
	expect(templates.publish("d", updated, 1)).toBe(true);
	templates.rename("d", updated.version, "r", "renamed");
	expect(templates.read("r")).toEqual({
		saved: { ...updated, name: "renamed" },
		draft: null,
	});
	templates.remove("r", updated.version);
	expect(templates.keys()).toEqual([]);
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
	const s = storage.session(root, "one");
	const revision = s.publish(null, record("one"), tabs);
	corrupt(s.location, "UPDATE sessions SET config = '[1]', tabs = '{}'");
	expect(s.read()).toEqual({
		revision,
		record: { name: "one", config: [1] },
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

test("a disappearing rollback journal is rechecked without trusting its replacement", () => {
	const settings = storage.settings(root);
	settings.replace("{}", 0);
	const journal = `${fs.realpathSync.native(settings.location)}-journal`;
	// Linux can return the last stat of an inode racing with unlink(2).
	const removed = statSync(settings.location);
	removed.nlink = 0;
	const original = fs.lstatSync;
	let journalReads = 0;
	const stat = spyOn(fs, "lstatSync").mockImplementation(((path, options) => {
		if (path === journal && !options?.bigint && ++journalReads === 1)
			return removed;
		return original(path, options);
	}) as typeof original);
	try {
		expect(settings.read()).toEqual({ source: "{}", revision: 1 });
		expect(journalReads).toBe(2);
		journalReads = 0;
		const target = join(root, "private");
		writeFileSync(target, "keep", { mode: 0o600 });
		symlinkSync(target, journal);
		failure(() => settings.replace("new", 1));
		expect(journalReads).toBe(2);
		expect(readFileSync(target, "utf8")).toBe("keep");
	} finally {
		stat.mockRestore();
	}
});

test("a system home alias and its managed volume open the same private database", () => {
	const base = fs.realpathSync.native(root);
	const volume = join(base, "volume");
	const home = join(volume, "users", "qa");
	const alias = join(base, "home");
	mkdirSync(home, { recursive: true, mode: 0o700 });
	symlinkSync(home, alias);
	const previous = process.env.BOATHOOK_STATE_DIR;
	const userHome = spyOn(os, "homedir").mockReturnValue(alias);
	const original = fs.lstatSync;
	const other = (process.getuid?.() ?? 0) + 1;
	let linkOwner = 0;
	let homeOwner = process.getuid?.();
	const stat = spyOn(fs, "lstatSync").mockImplementation(((path, options) => {
		const info = original(path, options);
		if (info && !options?.bigint) {
			if (path === alias) info.uid = linkOwner;
			if (path === volume) info.uid = other;
			if (path === home && homeOwner !== undefined) info.uid = homeOwner;
		}
		return info;
	}) as typeof original);
	try {
		delete process.env.BOATHOOK_STATE_DIR;
		const logical = storage.settings(join(alias, ".boathook"));
		expect(logical.read()).toBeNull();
		expect(logical.replace("{}", 0)).toBe(1);
		const physical = join(home, ".boathook");
		process.env.BOATHOOK_STATE_DIR = physical;
		expect(storage.settings(physical).read()).toEqual({
			revision: 1,
			source: "{}",
		});
		userHome.mockReturnValue(home);
		delete process.env.BOATHOOK_STATE_DIR;
		expect(storage.settings(physical).replace("{}", 1)).toBe(2);
		chmodSync(volume, 0o777);
		failure(() => storage.settings(physical).read());
		userHome.mockReturnValue(alias);
		failure(() => logical.read());
		userHome.mockReturnValue(home);
		chmodSync(volume, 0o755);
		const sibling = join(`${home}-other`, ".boathook");
		process.env.BOATHOOK_STATE_DIR = sibling;
		failure(() => storage.settings(sibling).replace("{}", 0));
		expect(existsSync(sibling)).toBe(false);
		userHome.mockReturnValue(alias);
		delete process.env.BOATHOOK_STATE_DIR;
		homeOwner = other;
		failure(() => logical.read());
		homeOwner = process.getuid?.();
		linkOwner = other;
		failure(() => logical.read());
	} finally {
		stat.mockRestore();
		userHome.mockRestore();
		if (previous === undefined) delete process.env.BOATHOOK_STATE_DIR;
		else process.env.BOATHOOK_STATE_DIR = previous;
	}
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
	failure(() => storage.session(link, "s").publish(null, record("bad"), tabs));
	expect(existsSync(join(dir, "sessions"))).toBe(false);
	expect(s.read()).toEqual({ source: "{}", revision: 1 });
});

test.each([
	"sessions/one/session.json",
	"sessions/one/state.sqlite",
	"state.sqlite",
	"templates/one/current.json",
	"settings.sqlite",
])("a root with %s cannot be initialized as an empty catalog", (file) => {
	const path = join(root, file);
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, "preserved");
	failure(() => storage.settings(root).replace("{}", 0));
	failure(() => storage.templates(root).keys());
	expect(readFileSync(path, "utf8")).toBe("preserved");
	expect(existsSync(join(root, "boathook.db"))).toBe(false);
});

test("concurrent first writes for different aggregates survive a publication race", async () => {
	const state = join(root, "state");
	const adapter = new URL(
		"../../packages/core/src/storage/sqlite.ts",
		import.meta.url,
	);
	const task = `const {sqliteStorage:storage}=await import(process.argv[1]);
 const {root,record,tabs}=JSON.parse(process.argv[2]);
 await new Promise(resolve=>{process.once('message',resolve);process.send('ready');});
 process.disconnect();
 if(record.name==='global')storage.settings(root).replace('{}',0);
 else storage.session(root,record.name).publish(null,record,tabs);`;
	const workers = ["global", "a", "b"].map((name) => {
		const ready = Promise.withResolvers<void>();
		const child = Bun.spawn(
			[
				process.execPath,
				"-e",
				task,
				adapter.href,
				JSON.stringify({ root: state, record: record(name), tabs }),
			],
			{
				env: { ...process.env, HOME: root, BOATHOOK_STATE_DIR: state },
				ipc: () => ready.resolve(),
				stderr: "inherit",
			},
		);
		return { child, ready: Promise.race([ready.promise, child.exited]) };
	});
	try {
		await Promise.all(workers.map((w) => w.ready));
		for (const { child } of workers) child.send("go");
		expect(await Promise.all(workers.map((w) => w.child.exited))).toEqual([
			0, 0, 0,
		]);
		expect(storage.settings(state).read()).toEqual({
			source: "{}",
			revision: 1,
		});
		for (const name of ["a", "b"])
			expect(storage.session(state, name).read()).toMatchObject({
				record: record(name),
				tabs,
			});
		expect(readdirSync(state)).toEqual(["boathook.db"]);
	} finally {
		for (const { child } of workers) if (child.exitCode === null) child.kill();
		await Promise.all(workers.map((w) => w.child.exited));
	}
});

test("a pending restart survives the previous daemon leaving and tokens stay private", () => {
	const session = storage.session(root, "one");
	const instance = {
		id: crypto.randomUUID(),
		pid: process.pid,
		socketPath: "test.sock",
	};
	const token = "d".repeat(64);
	const reservation = { name: "one", ownerPid: process.pid };
	session.reserve(reservation);
	expect(session.reservation()).toEqual(reservation);
	expect(session.endpoint()).toBeNull();
	session.beginStart(null, instance, token);
	expect(session.endpoint()).toBeNull();
	const first = session.publish(null, record("one"), tabs, instance.id);
	expect(session.reservation()).toBeNull();
	expect(session.endpoint()).toEqual({ ...instance, token });
	expect(JSON.stringify(session.read())).not.toContain(token);
	session.reserve(reservation);
	session.finishStop(instance.id, { revision: first, lastUsedAt: when });
	expect(session.reservation()).toEqual(reservation);
	expect(session.endpoint()).toBeNull();
	session.clearReservation();
	expect(session.reservation()).toBeNull();
});

test("cleanup registration never edits settings or exposes itself in a configuration export", () => {
	const settings = storage.settings(root);
	const entry = "/installed/boathook";
	settings.saveCleanup({ entry });
	expect(settings.read()).toBeNull();
	const source = "{ /* editable */ }";
	expect(settings.replace(source, 0)).toBe(1);
	expect(settings.readCleanup()).toEqual({ entry });
	const worker = {
		id: crypto.randomUUID(),
		revision: crypto.randomUUID(),
		pid: process.pid,
	};
	settings.saveCleanup({ entry, worker });
	expect(settings.read()).toEqual({ source, revision: 1 });
	expect(settings.replace("{}", 1)).toBe(2);
	expect(settings.readCleanup()).toEqual({ entry, worker });
});

test("failed launches release an unpublished slot and removal clears pending reservations", () => {
	const store = storage.session(root, "one");
	const instance = {
		id: crypto.randomUUID(),
		pid: process.pid,
		socketPath: "test.sock",
	};
	store.reserve({ name: "one", instance });
	store.beginStart(null, instance, "c".repeat(64));
	store.clearReservation();
	expect(storage.sessionKeys(root)).toEqual([]);
	const revision = store.publish(null, record("one"), tabs);
	store.reserve({ name: "one", ownerPid: process.pid });
	store.remove(revision);
	expect(storage.sessionKeys(root)).toEqual([]);
});
