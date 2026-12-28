import { constants, Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
	closeSync,
	constants as fs,
	fsyncSync,
	linkSync,
	lstatSync,
	openSync,
	readdirSync,
	realpathSync,
	type Stats,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import { ensurePrivateDirectory } from "../files.ts";
import { stateRoot } from "../paths.ts";

// SQL is static. Values are supplied separately to SQLite as bound parameters.
export const sql: (parts: TemplateStringsArray) => string = String.raw;

class StorageError extends CommandError {}

export function conflict(): never {
	throw new StorageError("STORAGE_CONFLICT", t("storage.sqlite.conflict"));
}

export function unavailable(): never {
	throw new StorageError(
		"STORAGE_UNAVAILABLE",
		t("storage.sqlite.unavailable"),
		1,
	);
}

export function protect<T>(operation: () => T): T {
	try {
		return operation();
	} catch (error) {
		if (error instanceof StorageError) throw error;
		const code = (error as NodeJS.ErrnoException)?.code ?? "";
		if (
			code === "SQLITE_CONSTRAINT_UNIQUE" ||
			code === "SQLITE_CONSTRAINT_PRIMARYKEY"
		)
			conflict();
		if (/^SQLITE_(BUSY|LOCKED)(_|$)/.test(code))
			throw new CommandError("STORAGE_BUSY", t("storage.sqlite.busy"), 3);
		// Native errors may contain paths, SQL or part of a saved value.
		unavailable();
	}
}

function entry(path: string) {
	return lstatSync(path, { throwIfNoEntry: false });
}

// Check the full path even before recursively creating a missing session.
// A caller can select the same root via a parent alias (like the socket).
// Never follow links at the selected root or anywhere below it.
function checkedPath(location: string) {
	const path = resolve(location);
	let directory = "/";
	let logical = "/";
	for (const name of dirname(path).split("/")) {
		if (!name) continue;
		logical = join(logical, name);
		const next = join(directory, name);
		const info = entry(next);
		if (info?.isSymbolicLink()) {
			const root = stateRoot();
			const systemAlias = directory === "/" && info.uid === 0;
			if (
				!systemAlias &&
				!(
					info.uid === process.getuid?.() &&
					root.startsWith(`${logical}/`) &&
					path.startsWith(`${root}/`)
				)
			)
				unavailable();
			directory = realpathSync.native(next);
			continue;
		}
		if (
			info &&
			(!info.isDirectory() ||
				(info.uid !== 0 && info.uid !== process.getuid?.()))
		)
			unavailable();
		directory = next;
	}
	return join(directory, basename(path));
}

function checkFile(file: Stats) {
	if (
		!file.isFile() ||
		file.uid !== process.getuid?.() ||
		file.nlink !== 1 ||
		(file.mode & 0o7777) !== 0o600
	)
		unavailable();
}

// Refuse to initialize over an incompatible root, even if it had no global
// settings. Never open old state or remove a template's existing profiles.
function hasOldRecords(directory: string) {
	for (const category of ["sessions", "templates"]) {
		const base = join(directory, category);
		const info = entry(base);
		if (!info) continue;
		if (!info.isDirectory() || info.uid !== process.getuid?.()) unavailable();
		const markers =
			category === "sessions"
				? ["session.json", "state.sqlite"]
				: ["current.json"];
		for (const item of readdirSync(base, { withFileTypes: true })) {
			if (
				item.isDirectory() &&
				markers.some((file) => entry(join(base, item.name, file)))
			)
				return true;
		}
	}
	return false;
}

export function checkSessionFormat(directory: string) {
	if (
		entry(join(directory, "session.json")) ||
		entry(join(directory, "state.sqlite"))
	)
		throw new StorageError(
			"STORAGE_UNAVAILABLE",
			t("storage.sqlite.legacy"),
			1,
		);
}

function inspect(path: string, sessionDirectory?: string) {
	const directory = dirname(path);
	const dir = entry(directory);
	if (!dir) return;
	if (!dir.isDirectory() || dir.uid !== process.getuid?.()) unavailable();
	if (
		entry(join(directory, "config.json")) ||
		entry(join(directory, "settings.sqlite")) ||
		entry(join(directory, "state.sqlite")) ||
		(!entry(path) && hasOldRecords(directory))
	)
		throw new StorageError(
			"STORAGE_UNAVAILABLE",
			t("storage.sqlite.legacy"),
			1,
		);
	if (sessionDirectory) checkSessionFormat(join(directory, sessionDirectory));
	let file = entry(path);
	// A concurrent first publication briefly has both the staging and final
	// names. Never open a file that is still linked elsewhere.
	if (file?.nlink === 2) {
		Bun.sleepSync(1);
		file = entry(path);
	}
	if (entry(`${path}-wal`) || entry(`${path}-shm`)) unavailable();
	const journalPath = `${path}-journal`;
	let journal = entry(journalPath);
	// On Linux lstat can observe the unlinked inode as SQLite commits in DELETE
	// mode. Recheck the name and validate any replacement before opening the DB.
	if (journal?.nlink === 0 && journal.isFile()) {
		Bun.sleepSync(1);
		journal = entry(journalPath);
	}
	if (journal) {
		if (!file) unavailable();
		checkFile(journal);
	}
	if (!file) return;
	if ((dir.mode & 0o7777) !== 0o700 || !file.size) unavailable();
	checkFile(file);
	// Opening a hot rollback journal can require writing back old pages.
	return journal ? "recover" : "read";
}

// Exclude CREATE even on writes. A stale handle cannot recreate a removed store.
const readOnly =
	constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_NOFOLLOW;
const readWrite =
	constants.SQLITE_OPEN_READWRITE | constants.SQLITE_OPEN_NOFOLLOW;

type OpenMode = "read" | "recover" | "write" | "create";

function configure(
	db: Database,
	mode: OpenMode | "probe",
	reason?: "stop" | "upgrade",
) {
	// Readers and final saves can wait for another session's flush. Keep
	// background writes and their probes short while commands are admitted.
	db.run(
		mode === "read" || mode === "recover" || reason !== undefined
			? sql`PRAGMA busy_timeout=500`
			: sql`PRAGMA busy_timeout=50`,
	);
	// A read-only WAL connection can create -shm and -wal on Linux. Use
	// SQLite's private WAL index mode before any schema access. In DELETE
	// mode a reader still takes a shared lock, released when we close it.
	if (mode === "read" || mode === "probe")
		db.run(sql`PRAGMA locking_mode=EXCLUSIVE`);
	db.run(
		sql`PRAGMA secure_delete=ON; PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL`,
	);
	if (
		db
			.query(
				mode === "create"
					? sql`PRAGMA journal_mode=DELETE`
					: sql`PRAGMA journal_mode`,
			)
			.values()[0]?.[0] !== "delete"
	)
		unavailable();
}

// Installer discovery must not run ordinary settings queries on an old schema.
export function installedVersion(root: string) {
	return protect(() => {
		const path = checkedPath(join(root, "boathook.db"));
		const mode = inspect(path);
		if (!mode) return;
		using db = new Database(path, mode === "read" ? readOnly : readWrite);
		configure(db, mode);
		return versionOf(db);
	});
}

export type Schema = { version: number; definitions: string[] };

function versionOf(db: Database) {
	return (
		db.query<{ user_version: number }, []>(sql`PRAGMA user_version`).get()
			?.user_version ?? unavailable()
	);
}

export function setVersion(db: Database, version: number) {
	if (!Number.isSafeInteger(version) || version < 1 || version > 2147483647)
		unavailable();
	// PRAGMA assignments do not accept bound parameters. Only validated integers enter the SQL.
	db.run(sql`PRAGMA user_version=` + version);
}

export function definitions(db: Database) {
	return db
		.query<{ sql: string }, []>(
			sql`SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY rowid`,
		)
		.all()
		.map((row) => row.sql);
}

export function validateSchema(db: Database, schema: Schema) {
	const objects = definitions(db);
	if (
		versionOf(db) !== schema.version ||
		objects.length !== schema.definitions.length ||
		objects.some((definition, i) => definition !== schema.definitions[i]) ||
		db.query(sql`PRAGMA quick_check(1)`).values()[0]?.[0] !== "ok"
	)
		unavailable();
}

function connect<T>(
	path: string,
	schema: Schema,
	mode: OpenMode,
	run: (db: Database) => T,
	reason?: "stop" | "upgrade",
): T {
	using db = new Database(path, mode === "read" ? readOnly : readWrite);
	configure(db, mode, reason);
	const work = db.transaction(() => {
		if (mode === "create") {
			for (const statement of schema.definitions) db.run(statement);
			setVersion(db, schema.version);
		} else validateSchema(db, schema);
		return run(db);
	});
	if (mode === "read" || mode === "recover") return work.deferred();
	// Take the exclusive lock before switching the executable. An outstanding
	// reader must block the upgrade before the rename, never at COMMIT.
	return reason === "upgrade" ? work.exclusive() : work.immediate();
}

// Only a closed database containing its first committed row becomes visible.
// link() publishes without replacement, even when several processes race.
function create<T>(
	path: string,
	sessionDirectory: string | undefined,
	schema: Schema,
	run: (db: Database) => T,
) {
	const directory = ensurePrivateDirectory(dirname(path));
	const temp = `${path}.${randomUUID()}`;
	writeFileSync(temp, "", { mode: 0o600, flag: "wx" });
	let result: T;
	try {
		result = connect(temp, schema, "create", run);
		checkFile(lstatSync(temp));
		if (inspect(path, sessionDirectory)) return { published: false } as const;
		try {
			linkSync(temp, path);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST")
				return { published: false } as const;
			throw error;
		}
	} finally {
		unlinkSync(temp);
	}
	// FULL synced the staged database. Persist its final name as well.
	const fd = openSync(directory, fs.O_RDONLY | fs.O_DIRECTORY | fs.O_NOFOLLOW);
	try {
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
	return { published: true, result } as const;
}

// Concurrent first writers stage separate private files. A losing writer applies
// its database-only operation to the winner, with all preconditions checked again.
export function database(
	root: string,
	schema: Schema,
	sessionDirectory?: string,
) {
	const location = join(root, "boathook.db");
	return {
		location,
		read<T>(read: (db: Database) => T): T | null {
			return protect(() => {
				const path = checkedPath(location);
				const mode = inspect(path, sessionDirectory);
				return mode ? connect(path, schema, mode, read) : null;
			});
		},
		write<T>(
			allowCreate: boolean,
			apply: (db: Database) => T,
			reason?: "stop" | "upgrade",
		): T {
			return protect(() => {
				const path = checkedPath(location);
				let mode = inspect(path, sessionDirectory);
				if (!mode) {
					if (!allowCreate) conflict();
					const staged = create(path, sessionDirectory, schema, apply);
					if (staged.published) return staged.result;
					mode = inspect(path, sessionDirectory);
					if (!mode) conflict();
				}
				if (mode === "read") {
					using probe = new Database(path, readOnly);
					configure(probe, "probe", reason);
				}
				return connect(path, schema, "write", apply, reason);
			});
		},
	};
}
