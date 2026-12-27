import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { Storage, StoredSession } from "./contract.ts";
import { singleton, sql, unavailable } from "./sqlite/database.ts";

const settingsSchema = sql`CREATE TABLE settings (
	id INTEGER PRIMARY KEY CHECK(id = 1),
	revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 9007199254740991),
	source TEXT NOT NULL
) STRICT`;
const sessionSchema = sql`CREATE TABLE session (
	id INTEGER PRIMARY KEY CHECK(id = 1),
	revision TEXT NOT NULL CHECK(length(revision) = 36),
	record TEXT NOT NULL,
	tabs TEXT,
	lastUsedAt TEXT
) STRICT`;
const sessionRevision =
	/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

type Settings = { source: string; revision: number };
type SessionRow = Omit<StoredSession, "record" | "tabs"> & {
	record: string;
	tabs: string | null;
};

// Serialize before taking the database lock. A custom toJSON can throw or
// return undefined, neither of which should surface data or clear a checkpoint.
function encode(value: object) {
	let encoded: string | undefined;
	try {
		encoded = JSON.stringify(value);
	} catch {
		unavailable();
	}
	return encoded ?? unavailable();
}

export const sqliteStorage: Storage = {
	settings(root) {
		const store = singleton(
			join(root, "settings.sqlite"),
			"config.json",
			settingsSchema,
			(db) =>
				db
					.query<Settings, []>(
						sql`SELECT revision, source FROM settings WHERE id = 1`,
					)
					.get() ?? unavailable(),
		);
		return {
			location: store.location,
			read: store.read,
			replace(source, expected) {
				if (expected === 0)
					store.insert(
						sql`INSERT INTO settings (id, revision, source) VALUES (1, 1, ?)`,
						source,
					);
				else
					store.update(
						expected,
						sql`UPDATE settings SET revision = revision + 1, source = ? WHERE id = 1`,
						source,
					);
				return expected + 1;
			},
		};
	},
	session(directory) {
		const store = singleton(
			join(directory, "state.sqlite"),
			"session.json",
			sessionSchema,
			(db): StoredSession => {
				const row = db
					.query<SessionRow, []>(
						sql`SELECT revision, record, tabs, lastUsedAt FROM session WHERE id = 1`,
					)
					.get();
				if (!row || !sessionRevision.test(row.revision)) unavailable();
				return {
					revision: row.revision,
					record: JSON.parse(row.record),
					tabs: row.tabs === null ? null : JSON.parse(row.tabs),
					lastUsedAt: row.lastUsedAt,
				};
			},
		);
		return {
			location: store.location,
			read: store.read,
			claim(expected) {
				const revision = randomUUID();
				store.update(
					expected,
					sql`UPDATE session SET revision = ?, lastUsedAt = NULL WHERE id = 1`,
					revision,
				);
				return revision;
			},
			publish(expected, record, tabs) {
				const revision = randomUUID();
				const values = [revision, encode(record), encode(tabs)];
				if (expected === null)
					store.insert(
						sql`INSERT INTO session (id, revision, record, tabs) VALUES (1, ?, ?, ?)`,
						...values,
					);
				else
					store.update(
						expected,
						sql`UPDATE session SET revision = ?, record = ?, tabs = ?, lastUsedAt = NULL WHERE id = 1`,
						...values,
					);
				return revision;
			},
			replace(expected, record) {
				const revision = randomUUID();
				store.update(
					expected,
					sql`UPDATE session SET revision = ?, record = ? WHERE id = 1`,
					revision,
					encode(record),
				);
				return revision;
			},
			reset(expected, record, lastUsedAt) {
				const revision = randomUUID();
				store.update(
					expected,
					sql`UPDATE session SET revision = ?, record = ?, tabs = NULL, lastUsedAt = ? WHERE id = 1`,
					revision,
					encode(record),
					lastUsedAt,
				);
				return revision;
			},
			checkpoint(expected, tabs) {
				store.update(
					expected,
					sql`UPDATE session SET tabs = ? WHERE id = 1`,
					encode(tabs),
				);
			},
			saveUsage(expected, lastUsedAt) {
				store.update(
					expected,
					sql`UPDATE session SET lastUsedAt = ? WHERE id = 1`,
					lastUsedAt,
				);
			},
		};
	},
};
