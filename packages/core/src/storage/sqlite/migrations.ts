import { Database } from "bun:sqlite";
import { definitions, type Schema, sql, unavailable } from "./database.ts";

// The session UUID survives a rename. The lookup key also locates the local
// profile and recovery files by name when the database cannot be opened.
const v1 = [
	sql`CREATE TABLE settings (
		id INTEGER PRIMARY KEY CHECK(id = 1),
		revision INTEGER NOT NULL CHECK(revision BETWEEN 0 AND 9007199254740991),
		source TEXT NOT NULL,
		cleanup TEXT
	) STRICT`,
	sql`CREATE TABLE sessions (
		id TEXT PRIMARY KEY,
		key TEXT NOT NULL UNIQUE,
		name TEXT NOT NULL UNIQUE,
		revision TEXT NOT NULL CHECK(length(revision) = 36),
		config TEXT NOT NULL,
		template TEXT,
		template_version TEXT,
		profile_probe INTEGER CHECK(profile_probe = 1),
		tabs TEXT,
		last_used_at TEXT,
		created_at TEXT NOT NULL
	) STRICT`,
	sql`CREATE TABLE session_runtime (
		key TEXT PRIMARY KEY,
		session_id TEXT UNIQUE REFERENCES sessions(id) ON DELETE CASCADE,
		reservation TEXT,
		instance_id TEXT UNIQUE,
		daemon_pid INTEGER CHECK(daemon_pid > 0),
		socket_path TEXT,
		auth_token TEXT CHECK(length(auth_token)=64),
		status TEXT NOT NULL CHECK(status IN ('reserved','starting','running')),
		started_at TEXT,
		CHECK(status!='reserved' OR reservation IS NOT NULL),
		CHECK((status='reserved') = (instance_id IS NULL)),
		CHECK((status='reserved') = (daemon_pid IS NULL)),
		CHECK((status='reserved') = (socket_path IS NULL)),
		CHECK((status='reserved') = (auth_token IS NULL)),
		CHECK((status='reserved') = (started_at IS NULL)),
		CHECK(status!='running' OR session_id IS NOT NULL)
	) STRICT`,
	sql`CREATE TABLE templates (
		key TEXT PRIMARY KEY,
		name TEXT NOT NULL UNIQUE,
		version TEXT UNIQUE,
		url TEXT,
		state TEXT CHECK(state IN ('unchecked','ready')),
		saved_at TEXT,
		login_session TEXT UNIQUE,
		login_url TEXT,
		CHECK(version IS NOT NULL OR login_session IS NOT NULL),
		CHECK((login_session IS NULL) = (login_url IS NULL)),
		CHECK((version IS NULL) = (saved_at IS NULL) AND (version IS NULL) = (state IS NULL))
	) STRICT`,
];

export type Migration = { version: number; sql: readonly string[] };
// Append one numbered, deterministic SQL step per format. Never edit a shipped step.
// SQLite owns the exact CREATE text, including rewrites made by ALTER TABLE.
export const migrations: readonly Migration[] = [{ version: 1, sql: v1 }];

function setVersion(db: Database, version: number) {
	if (!Number.isSafeInteger(version) || version < 1 || version > 2147483647)
		unavailable();
	// PRAGMA assignments do not accept bound parameters. Only validated integers enter the SQL.
	db.run(sql`PRAGMA user_version=` + version);
}

export function advance(
	db: Database,
	steps: readonly Migration[],
	from: number,
) {
	for (const step of steps.slice(from)) {
		if (step.version !== from + 1 || !step.sql.length) unavailable();
		from = step.version;
		for (const statement of step.sql) db.run(statement);
		setVersion(db, step.version);
	}
}

export function schemaAt(
	steps: readonly Migration[],
	version = steps.length,
): Schema {
	if (version < 1 || version > steps.length) unavailable();
	using db = new Database(":memory:");
	db.run(sql`PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON`);
	db.transaction(() => advance(db, steps.slice(0, version), 0))();
	return {
		version,
		definitions: definitions(db),
		image: Buffer.from(
			Bun.deflateSync(new Uint8Array(db.serialize())),
		).toString("base64"),
	};
}

export function latestSchema() {
	return schemaAt(migrations);
}
