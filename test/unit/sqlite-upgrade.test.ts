import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import assert from "node:assert/strict";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { resolveConfig } from "../../packages/core/src/config/session.ts";
import { namedId } from "../../packages/core/src/session/paths.ts";
import { database } from "../../packages/core/src/storage/sqlite/database.ts";
import {
	migrations,
	schemaAt,
} from "../../packages/core/src/storage/sqlite/migrations.ts";
import {
	databaseUpgrade,
	importLegacyDatabase,
} from "../../packages/core/src/storage/sqlite/upgrade.ts";

// Future versions exist only in this test. Preserve the first released format.
const first = migrations[0];
assert(first);
const history = [
	first,
	{
		version: 2,
		sql: [
			"ALTER TABLE sessions ADD COLUMN note TEXT",
			"UPDATE sessions SET note = name",
		],
	},
	{
		version: 3,
		sql: [
			"CREATE TABLE notes (name TEXT PRIMARY KEY, value TEXT) STRICT",
			"INSERT INTO notes SELECT name, note FROM sessions",
			"CREATE INDEX notes_value ON notes(value)",
		],
	},
] as const;
let root: string, file: string, backup: string;
function seed(version = 1) {
	const store = database(root, schemaAt(history, version));
	if (version === 1) {
		using db = new Database(store.location, { create: true });
		chmodSync(store.location, 0o600);
		db.exec(
			readFileSync(join(import.meta.dir, "../fixtures/sqlite-v1.sql"), "utf8"),
		);
	}
	store.write(true, (db) =>
		db.run(
			"INSERT INTO sessions(id,key,name,revision,config,created_at) VALUES('a','a','qa',?,'{}','now')",
			[crypto.randomUUID()],
		),
	);
	return store.location;
}
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "boathook-schema-"));
	file = seed();
	backup = join(root, "backup.db");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
function version(path = file) {
	using db = new Database(path, { readonly: true });
	return db.query("PRAGMA user_version").values()[0]?.[0];
}

test("a rehearsal and direct upgrade have the same schema as a fresh install", () => {
	const before = readFileSync(file);
	const change = databaseUpgrade(root, history);
	assert(change);
	expect([change.from, change.to]).toEqual([1, 3]);
	const snapshot = change.snapshot();
	const stage = join(root, "stage");
	change.stage(snapshot, stage);
	expect(readFileSync(file)).toEqual(before);
	const target = schemaAt(history);
	const read = (directory: string) =>
		database(directory, target).read((db) =>
			db.query("SELECT * FROM notes").values(),
		);
	expect(read(stage)).toEqual([["qa", "qa"]]);
	expect(() => read(root)).toThrow();
	change.commit(snapshot, backup, { entry: "new" }, () => {});
	expect(read(root)).toEqual(read(stage));
	expect(version(backup)).toBe(1);
	expect(statSync(backup).mode & 0o777).toBe(0o600);
	expect(readFileSync(backup)).toEqual(before);
	expect(version()).toBe(3);
	expect(databaseUpgrade(root, history)).toBeUndefined();
	expect(
		database(join(root, "new"), target).write(true, (db) =>
			db.query("SELECT count(*) FROM notes").values(),
		),
	).toEqual([[0]]);
});

test("direct legacy import backfills the same data as upgrading a populated V1", async () => {
	const stage = join(root, "imported");
	const record = { name: "qa", config: await resolveConfig({}, root, {}) };
	importLegacyDatabase(
		stage,
		"{}",
		{
			sessions: [
				{ key: "a", record, tabs: null, usage: new Date().toISOString() },
			],
			templates: [],
		},
		history,
	);
	const change = databaseUpgrade(root, history);
	assert(change);
	change.commit(change.snapshot(), backup, {}, () => {});
	for (const dir of [root, stage]) {
		expect(
			database(dir, schemaAt(history)).read((db) =>
				db
					.query(
						"SELECT sessions.note,notes.value FROM sessions JOIN notes USING(name)",
					)
					.values(),
			),
		).toEqual([["qa", "qa"]]);
	}
});

test("new databases include seed rows and SQLite-managed sequences", () => {
	const steps = [
		first,
		{
			version: 2,
			sql: [
				"CREATE TABLE policies(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT) STRICT",
				"INSERT INTO policies(name) VALUES ('default')",
			],
		},
	];
	const target = schemaAt(steps);
	const change = databaseUpgrade(root, steps);
	assert(change);
	change.commit(change.snapshot(), backup, {}, () => {});
	for (const dir of [root, join(root, "empty")]) {
		const store = database(dir, target);
		store.write(true, (db) =>
			db.run("INSERT INTO policies(name) VALUES ('custom')"),
		);
		expect(
			store.read((db) =>
				db.query("SELECT * FROM policies ORDER BY id").values(),
			),
		).toEqual([
			[1, "default"],
			[2, "custom"],
		]);
	}
});

test("only missing steps run and a failed entry switch rolls the whole upgrade back", () => {
	rmSync(file);
	seed(2);
	const change = databaseUpgrade(root, history);
	assert(change);
	const snapshot = change.snapshot();
	expect(() =>
		change.commit(snapshot, backup, {}, () => {
			throw Error("switch");
		}),
	).toThrow();
	expect(version()).toBe(2);
	expect(snapshot).toEqual(readFileSync(file));
	expect(version(backup)).toBe(2);
	change.commit(snapshot, join(root, "retry.db"), {}, () => {});
	expect(version()).toBe(3);
});

test("a data-dependent failure in the last migration leaves no partial DDL", () => {
	const change = databaseUpgrade(root, [
		...history,
		{ version: 4, sql: ["INSERT INTO notes SELECT name,note FROM sessions"] },
	]);
	assert(change);
	const snapshot = change.snapshot();
	expect(() => change.stage(snapshot, join(root, "stage"))).toThrow();
	expect(() => change.commit(snapshot, backup, {}, () => {})).toThrow();
	expect(snapshot).toEqual(readFileSync(file));
	expect(version()).toBe(1);
});

test("a reader blocks migration before backup or entry switch", async () => {
	const change = databaseUpgrade(root, history);
	assert(change);
	const snapshot = change.snapshot();
	let switched = false;
	const commit = () =>
		change.commit(snapshot, backup, {}, () => {
			switched = true;
		});
	const locked = Promise.withResolvers<void>();
	const reader = Bun.spawn(
		[
			process.execPath,
			"-e",
			`import { Database } from "bun:sqlite";
		const db = new Database(process.argv[1], { readonly: true });
		db.run("BEGIN; SELECT name FROM sessions");
		process.send("reading");
		await Bun.stdin.text();
		db.run("ROLLBACK");
		process.disconnect();`,
			file,
		],
		{ stdin: "pipe", ipc: () => locked.resolve(), stderr: "inherit" },
	);
	try {
		await Promise.race([locked.promise, reader.exited]);
		expect(reader.exitCode).toBeNull();
		expect(commit).toThrow(expect.objectContaining({ code: "STORAGE_BUSY" }));
		expect(switched).toBe(false);
		expect(existsSync(backup)).toBe(false);
	} finally {
		reader.stdin.end();
		expect(await reader.exited).toBe(0);
	}
	commit();
	expect(switched).toBe(true);
	expect(version()).toBe(3);
});

test("a concurrent change or a pending launch cannot be overwritten", () => {
	const change = databaseUpgrade(root, history);
	assert(change);
	const snapshot = change.snapshot();
	using db = new Database(file);
	db.run("UPDATE sessions SET name='later'");
	expect(() => change.commit(snapshot, backup, {}, () => {})).toThrow();
	db.run(
		"INSERT INTO session_runtime(key,status,reservation) VALUES('r','reserved','{}')",
	);
	expect(() =>
		change.commit(change.snapshot(), backup, {}, () => {}),
	).toThrow();
	expect(version()).toBe(1);
	expect(existsSync(backup)).toBe(false);
});

test("refuse holes, reordered steps and unsafe backups", () => {
	expect(() => schemaAt([first, history[2]])).toThrow();
	expect(() => schemaAt([...history, history[1]])).toThrow();
	const change = databaseUpgrade(root, history);
	assert(change);
	expect(() => change.commit(change.snapshot(), file, {}, () => {})).toThrow();
	symlinkSync(file, backup);
	expect(() =>
		change.commit(change.snapshot(), backup, {}, () => {}),
	).toThrow();
	expect(version()).toBe(1);
	chmodSync(file, 0o644);
	expect(() => databaseUpgrade(root, history)).toThrow();
});
for (const statement of [
	"PRAGMA user_version=0",
	"PRAGMA user_version=4",
	"PRAGMA user_version=2",
	"CREATE TRIGGER bad AFTER UPDATE ON sessions BEGIN SELECT 1; END",
	"CREATE TABLE unknown (v TEXT)",
]) {
	test(`reject an unrecognized source before migration: ${statement}`, () => {
		using db = new Database(file);
		db.run(statement);
		expect(() => databaseUpgrade(root, history)).toThrow();
	});
}

// Use a separate process so its synthetic future schema never becomes the test
// runner's storage contract. Stop at the actual rename, before SQLite COMMIT.
function installer(from = 1) {
	const entry = join(root, "boathook");
	const previous = join(root, "releases/10.0.0/bin/boathook");
	const target = join(root, "releases/10.1.0/bin/boathook");
	for (const path of [previous, target]) {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, "fixture");
	}
	symlinkSync(previous, entry);
	database(root, schemaAt(history, from)).write(false, (db) =>
		db.run("DELETE FROM sessions"),
	);
	function install(mode: string) {
		return Bun.spawnSync(
			[
				process.execPath,
				"-e",
				`
   import * as fs from 'node:fs';
   import {spyOn} from 'bun:test';
   import assert from 'node:assert/strict';
   const {migrations}=await import('./packages/core/src/storage/sqlite/migrations.ts');
   migrations.splice(0,migrations.length,...${JSON.stringify(history)});
   const {entry,target,previous,mode}=process.env;
   const rename=fs.renameSync;
   spyOn(fs,'renameSync').mockImplementation((src,dest)=>{
    if(mode==='after-commit' && dest.endsWith('/previous.db'))process.kill(process.pid,'SIGKILL');
    rename(src,dest);
    if(dest===entry && mode==='kill')process.kill(process.pid,'SIGKILL');
   });
   const {probeDatabase,upgradeDatabase}=await import('./scripts/installer/upgrade-db.ts');
   const pending=await probeDatabase();
   if(mode==='current'){assert.equal(pending,'current');process.exit(0);}
   assert.equal(pending,'upgrade-db');
   await upgradeDatabase({entry,target,mode,manifest:{version:'10.1.0',plugins:[]},
    sessionInventory:async old=>{assert.equal(old,previous);return [];},
    stopForUpgrade:async old=>{fs.writeFileSync(''+entry+'.stop','');assert.notEqual(mode,'--dry-run');assert.equal(old,previous);}
   });
  `,
			],
			{
				cwd: join(import.meta.dir, "../.."),
				env: {
					...process.env,
					BOATHOOK_STATE_DIR: root,
					HOME: root,
					TMPDIR: root,
					entry,
					target,
					previous,
					mode,
				},
			},
		);
	}
	function success(mode: string) {
		const result = install(mode);
		assert(result.success, result.stderr.toString());
	}
	return { entry, previous, target, install, success };
}

test("the installer resumes an interrupted entry switch with the original CLI", () => {
	const { entry, previous, target, install, success } = installer();
	const dir = join(root, "backups");
	const pending = join(dir, ".pending-v3.db");
	// The old CLI cannot list an interrupted launch without a saved session.
	// Refuse before any stop, even when the user has supplied --yes.
	{
		using db = new Database(file);
		db.run(
			"INSERT INTO session_runtime(key,status,reservation) VALUES(?,'reserved',?)",
			[namedId("pending"), JSON.stringify({ name: "pending" })],
		);
		for (const mode of ["--dry-run", "--yes"]) {
			const result = install(mode);
			expect(result.success).toBe(false);
			expect(result.stderr.toString()).toContain("pending");
			expect(existsSync(`${entry}.stop`)).toBe(false);
			expect(readlinkSync(entry)).toBe(previous);
			expect(existsSync(dir)).toBe(false);
		}
		expect(db.run("DELETE FROM session_runtime").changes).toBe(1);
	}
	const before = readFileSync(file);
	success("--dry-run");
	expect(readFileSync(file)).toEqual(before);
	expect(existsSync(dir)).toBe(false);
	expect(readlinkSync(entry)).toBe(previous);
	const interrupted = install("kill");
	assert.equal(
		interrupted.signalCode,
		"SIGKILL",
		interrupted.stderr.toString(),
	);
	expect(readlinkSync(entry)).toBe(target);
	expect(readdirSync(dir)).toEqual([".pending-v3.db"]);
	expect(readFileSync(pending)).toEqual(before);
	const inode = statSync(pending).ino;
	success("--yes");
	expect(version()).toBe(3);
	expect(readlinkSync(entry)).toBe(target);
	expect(existsSync(join(root, ".boathook-10.1.0.previous"))).toBe(false);
	success("current");
	expect(readdirSync(dir)).toEqual(["previous.db"]);
	const previousDB = join(dir, "previous.db");
	expect(statSync(previousDB).ino).toBe(inode);
	expect(readFileSync(previousDB)).toEqual(before);
	expect(statSync(dir).mode & 0o777).toBe(0o700);
	expect(statSync(previousDB).mode & 0o777).toBe(0o600);
}, 15000);

test("only a verified commit replaces the last backup and interrupted rotation resumes without another stop", () => {
	const dir = join(root, "backups");
	mkdirSync(dir, { mode: 0o700 });
	const last = join(dir, "previous.db");
	const archive = join(dir, "legacy.tar");
	writeFileSync(archive, "legacy", { mode: 0o600 });
	renameSync(file, last);
	seed(2);
	const { entry, target, install, success } = installer(2);
	const old = readFileSync(last);
	const before = readFileSync(file);
	expect(install("kill").signalCode).toBe("SIGKILL");
	expect(readFileSync(last)).toEqual(old);
	expect(install("after-commit").signalCode).toBe("SIGKILL");
	expect(version()).toBe(3);
	expect(readlinkSync(entry)).toBe(target);
	expect(readFileSync(last)).toEqual(old);
	rmSync(`${entry}.stop`);
	success("--dry-run");
	expect(readFileSync(last)).toEqual(old);
	success("--yes");
	success("current");
	expect(existsSync(`${entry}.stop`)).toBe(false);
	expect(readFileSync(last)).toEqual(before);
	expect(readFileSync(archive, "utf8")).toBe("legacy");
	expect(readdirSync(dir).sort()).toEqual(["legacy.tar", "previous.db"]);
	expect(existsSync(join(root, ".boathook-10.1.0.previous"))).toBe(false);
}, 15000);

test("unsafe or unrelated backups block the installer before shutdown", () => {
	const { install, entry } = installer();
	const dir = join(root, "backups");
	const before = readFileSync(file);
	function refused() {
		expect(install("--yes").success).toBe(false);
		expect(existsSync(`${entry}.stop`)).toBe(false);
		expect(readFileSync(file)).toEqual(before);
	}
	symlinkSync(root, dir);
	refused();
	rmSync(dir);
	mkdirSync(dir, { mode: 0o700 });
	const last = join(dir, "previous.db");
	symlinkSync(file, last);
	refused();
	rmSync(last);
	for (const path of [last, join(dir, ".pending-v3.db")]) {
		writeFileSync(path, "foreign", { mode: 0o600 });
		refused();
		expect(readFileSync(path, "utf8")).toBe("foreign");
		rmSync(path);
	}
	const pending = join(dir, ".pending-v3.db");
	writeFileSync(pending, before, { mode: 0o600 });
	{
		using stale = new Database(pending);
		stale.run("INSERT INTO settings(id,revision,source) VALUES (1,1,'{}')");
	}
	const staleImage = readFileSync(pending);
	refused();
	expect(readFileSync(pending)).toEqual(staleImage);
});
