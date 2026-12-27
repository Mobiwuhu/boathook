import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { SessionRecord } from "../session/store.ts";
import type { Storage, StoredSession } from "./contract.ts";
import { conflict, database, sql, unavailable } from "./sqlite/database.ts";

// The session UUID survives a rename. The lookup key also locates the local
// profile and recovery files by name when the database cannot be opened.
const schema = [
	sql`CREATE TABLE settings (
		id INTEGER PRIMARY KEY CHECK(id = 1),
		revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 9007199254740991),
		source TEXT NOT NULL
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
		instance_id TEXT NOT NULL UNIQUE,
		daemon_pid INTEGER NOT NULL CHECK(daemon_pid > 0),
		socket_path TEXT NOT NULL,
		status TEXT NOT NULL CHECK(status IN ('starting','running')),
		started_at TEXT NOT NULL,
		CHECK(status='starting' OR session_id IS NOT NULL)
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

const uuid =
	/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
type Settings = { source: string; revision: number };
type SessionRow = {
	id: string;
	revision: string;
	name: string;
	config: string;
	template: string | null;
	template_version: string | null;
	profile_probe: number | null;
	tabs: string | null;
	last_used_at: string | null;
};
type TemplateRow = {
	name: string;
	version: string | null;
	url: string | null;
	state: string | null;
	saved_at: string | null;
	login_session: string | null;
	login_url: string | null;
};

function encode(value: object) {
	try {
		const encoded = JSON.stringify(value);
		if (encoded !== undefined) return encoded;
	} catch {
		/* Never include a saved value or custom serializer error. */
	}
	return unavailable();
}

function fields(record: SessionRecord) {
	return [
		record.name,
		encode(record.config),
		record.template ?? null,
		record.templateVersion ?? null,
		record.profileProbe ? 1 : null,
	];
}

function exactlyOne(result: { changes: number }) {
	if (result.changes !== 1) conflict();
}

function readSession(db: Database, key: string): StoredSession | null {
	const row = db
		.query<SessionRow, [string]>(sql`SELECT * FROM sessions WHERE key=?`)
		.get(key);
	if (!row) return null;
	if (!uuid.test(row.id) || !uuid.test(row.revision)) unavailable();
	return {
		revision: row.revision,
		record: {
			name: row.name,
			config: JSON.parse(row.config),
			...(row.template !== null && { template: row.template }),
			...(row.template_version !== null && {
				templateVersion: row.template_version,
			}),
			...(row.profile_probe && { profileProbe: true }),
		},
		tabs: row.tabs === null ? null : JSON.parse(row.tabs),
		lastUsedAt: row.last_used_at,
	};
}

function checkRevision(db: Database, key: string, expected: string | null) {
	if ((readSession(db, key)?.revision ?? null) !== expected) conflict();
}
function countSaved(db: Database) {
	return (
		db
			.query<{ n: number }, []>(
				sql`SELECT count(*) AS n FROM templates WHERE version IS NOT NULL`,
			)
			.get()?.n ?? unavailable()
	);
}

export const sqliteStorage: Storage = {
	settings(root) {
		const store = database(root, schema);
		return {
			location: store.location,
			read: () =>
				store.read((db) =>
					db
						.query<Settings, []>(
							sql`SELECT source, revision FROM settings WHERE id=1`,
						)
						.get(),
				),
			replace(source, expected) {
				return store.write(expected === 0, (db) => {
					if (expected === 0)
						exactlyOne(
							db.run(
								sql`INSERT INTO settings(id,revision,source) VALUES (1,1,?) ON CONFLICT(id) DO NOTHING`,
								[source],
							),
						);
					else
						exactlyOne(
							db.run(
								sql`UPDATE settings SET source=?,revision=revision+1 WHERE id=1 AND revision=?`,
								[source, expected],
							),
						);
					return expected + 1;
				});
			},
		};
	},
	sessionKeys(root) {
		return (
			database(root, schema).read((db) =>
				db
					.query<{ key: string }, []>(
						sql`SELECT key FROM sessions UNION SELECT key FROM session_runtime`,
					)
					.all()
					.map((r) => r.key),
			) ?? []
		);
	},
	session(root, key) {
		const store = database(root, schema, join("sessions", key, "session.json"));
		function claim(db: Database, expected: string) {
			const revision = randomUUID();
			exactlyOne(
				db.run(
					sql`UPDATE sessions SET revision=?,last_used_at=NULL WHERE key=? AND revision=?`,
					[revision, key, expected],
				),
			);
			return revision;
		}
		return {
			location: store.location,
			read: () => store.read((db) => readSession(db, key)),
			claim(expected) {
				return store.write(false, (db) => claim(db, expected));
			},
			beginStart(expected, instance) {
				return store.write(expected === null, (db) => {
					checkRevision(db, key, expected);
					const revision = expected === null ? null : claim(db, expected);
					// Only the owner of the profile lock can transfer a slot. The previous
					// daemon may have been killed before it could release its registration.
					db.run(
						sql`INSERT INTO session_runtime(key, session_id, instance_id, daemon_pid,
							    socket_path, status, started_at)
							VALUES (?, (SELECT id FROM sessions WHERE key=?), ?, ?, ?, 'starting', ?)
							ON CONFLICT(key) DO UPDATE
							SET session_id=excluded.session_id, instance_id=excluded.instance_id,
							    daemon_pid=excluded.daemon_pid, socket_path=excluded.socket_path,
							    status='starting', started_at=excluded.started_at`,
						[
							key,
							key,
							instance.id,
							instance.pid,
							instance.socketPath,
							new Date().toISOString(),
						],
					);
					return revision;
				});
			},
			finishStop(instanceId, activity) {
				store.write(false, (db) => {
					const removed = db.run(
						sql`DELETE FROM session_runtime WHERE key=? AND instance_id=?`,
						[key, instanceId],
					);
					if (activity) {
						exactlyOne(removed);
						exactlyOne(
							db.run(
								sql`UPDATE sessions SET last_used_at=? WHERE key=? AND revision=?`,
								[activity.lastUsedAt, key, activity.revision],
							),
						);
					}
				});
			},
			publish(expected, record, tabs, instanceId) {
				const revision = randomUUID();
				const values = [...fields(record), encode(tabs), revision];
				return store.write(expected === null && !instanceId, (db) => {
					checkRevision(db, key, expected);
					if (expected === null)
						exactlyOne(
							db.run(
								sql`INSERT INTO sessions(name, config, template, template_version,
									    profile_probe, tabs, revision, key, id, created_at)
									VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
								[...values, key, randomUUID(), new Date().toISOString()],
							),
						);
					else
						exactlyOne(
							db.run(
								sql`UPDATE sessions
									SET name=?, config=?, template=?, template_version=?,
									    profile_probe=?, tabs=?,
									    revision=?,
									    last_used_at=NULL
									WHERE key=? AND revision=?`,
								[...values, key, expected],
							),
						);
					if (instanceId !== undefined)
						exactlyOne(
							db.run(
								sql`UPDATE session_runtime
									SET session_id=(SELECT id FROM sessions WHERE key=?),
									    status='running'
									WHERE key=? AND instance_id=? AND status='starting'`,
								[key, key, instanceId],
							),
						);
					return revision;
				});
			},
			rename(expected, nextKey, name) {
				const revision = randomUUID();
				return store.write(false, (db) => {
					exactlyOne(
						db.run(
							sql`UPDATE sessions SET name=?,key=?,revision=? WHERE key=? AND revision=?`,
							[name, nextKey, revision, key, expected],
						),
					);
					db.run(sql`DELETE FROM session_runtime WHERE key=?`, [key]);
					return revision;
				});
			},
			remove(expected) {
				store.write(false, (db) =>
					exactlyOne(
						db.run(sql`DELETE FROM sessions WHERE key=? AND revision=?`, [
							key,
							expected,
						]),
					),
				);
			},
			replace(expected, record) {
				const revision = randomUUID();
				const values = fields(record);
				store.write(false, (db) =>
					exactlyOne(
						db.run(
							sql`UPDATE sessions
								SET name=?, config=?, template=?, template_version=?,
								    profile_probe=?,
								    revision=?
								WHERE key=? AND revision=?`,
							[...values, revision, key, expected],
						),
					),
				);
				return revision;
			},
			reset(expected, record, time) {
				const revision = randomUUID();
				const values = fields(record);
				store.write(false, (db) =>
					exactlyOne(
						db.run(
							sql`UPDATE sessions
								SET name=?, config=?, template=?, template_version=?,
								    profile_probe=?,
								    revision=?, tabs=NULL,
								    last_used_at=?
								WHERE key=? AND revision=?`,
							[...values, revision, time, key, expected],
						),
					),
				);
				return revision;
			},
			checkpoint(expected, tabs) {
				const json = encode(tabs);
				store.write(false, (db) =>
					exactlyOne(
						db.run(sql`UPDATE sessions SET tabs=? WHERE key=? AND revision=?`, [
							json,
							key,
							expected,
						]),
					),
				);
			},
			saveUsage(expected, time) {
				store.write(false, (db) =>
					exactlyOne(
						db.run(
							sql`UPDATE sessions SET last_used_at=? WHERE key=? AND revision=?`,
							[time, key, expected],
						),
					),
				);
			},
		};
	},
	templates(root) {
		const store = database(root, schema);
		return {
			read(key) {
				return store.read((db) => {
					const row = db
						.query<TemplateRow, [string]>(
							sql`SELECT * FROM templates WHERE key=?`,
						)
						.get(key);
					if (!row) return null;
					return {
						saved:
							row.version === null
								? null
								: {
										name: row.name,
										version: row.version,
										state: row.state,
										savedAt: row.saved_at,
										...(row.url !== null && { url: row.url }),
									},
						draft:
							row.login_session === null
								? null
								: {
										name: row.name,
										loginSession: row.login_session,
										url: row.login_url,
									},
					};
				});
			},
			keys: () =>
				store.read((db) =>
					db
						.query<{ key: string }, []>(sql`SELECT key FROM templates`)
						.all()
						.map((r) => r.key),
				) ?? [],
			countSaved: () => store.read(countSaved) ?? 0,
			hasLoginSession(name) {
				return (
					store.read((db) =>
						Boolean(
							db
								.query(sql`SELECT 1 FROM templates WHERE login_session=?`)
								.get(name),
						),
					) ?? false
				);
			},
			saveDraft(key, draft, expected) {
				store.write(expected === undefined, (db) => {
					const current = db
						.query<{ version: string | null }, [string]>(
							sql`SELECT version FROM templates WHERE key=?`,
						)
						.get(key);
					if ((current?.version ?? undefined) !== expected) conflict();
					exactlyOne(
						db.run(
							sql`INSERT INTO templates(key, name, login_session, login_url)
								VALUES (?, ?, ?, ?)
								ON CONFLICT(key) DO UPDATE
								SET login_session=excluded.login_session, login_url=excluded.login_url
								WHERE templates.name=excluded.name AND templates.login_session IS NULL`,
							[key, draft.name, draft.loginSession, draft.url],
						),
					);
				});
			},
			clearDraft(key, expected) {
				store.write(false, (db) => {
					if (expected === undefined)
						exactlyOne(
							db.run(
								sql`DELETE FROM templates WHERE key=? AND version IS NULL`,
								[key],
							),
						);
					else
						exactlyOne(
							db.run(
								sql`UPDATE templates
									SET login_session=NULL, login_url=NULL
									WHERE key=? AND version=? AND login_session IS NOT NULL`,
								[key, expected],
							),
						);
				});
			},
			publish(key, snapshot, limit) {
				return store.write(true, (db) => {
					if (
						limit !== undefined &&
						countSaved(db) >= limit &&
						!db
							.query(
								sql`SELECT 1 FROM templates WHERE key=? AND version IS NOT NULL`,
							)
							.get(key)
					)
						return false;
					exactlyOne(
						db.run(
							sql`INSERT INTO templates(key, name, version, url, state, saved_at)
								VALUES (?, ?, ?, ?, ?, ?)
								ON CONFLICT(key) DO UPDATE
								SET version=excluded.version, url=excluded.url, state=excluded.state,
								    saved_at=excluded.saved_at,
								    login_session=NULL, login_url=NULL
								WHERE templates.name=excluded.name`,
							[
								key,
								snapshot.name,
								snapshot.version,
								snapshot.url ?? null,
								snapshot.state,
								snapshot.savedAt,
							],
						),
					);
					return true;
				});
			},
			remove(key, version) {
				store.write(false, (db) =>
					exactlyOne(
						db.run(
							sql`DELETE FROM templates WHERE key=? AND version=? AND login_session IS NULL`,
							[key, version],
						),
					),
				);
			},
			rename(key, version, nextKey, name) {
				store.write(false, (db) =>
					exactlyOne(
						db.run(
							sql`UPDATE templates SET key=?,name=? WHERE key=? AND version=? AND login_session IS NULL`,
							[nextKey, name, key, version],
						),
					),
				);
			},
		};
	},
};
