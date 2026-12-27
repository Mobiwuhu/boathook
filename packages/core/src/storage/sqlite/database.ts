import { constants, Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
	closeSync,
	constants as fs,
	fsyncSync,
	linkSync,
	lstatSync,
	openSync,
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

function conflict(): never {
	throw new StorageError("STORAGE_CONFLICT", t("storage.sqlite.conflict"));
}

export function unavailable(): never {
	throw new StorageError(
		"STORAGE_UNAVAILABLE",
		t("storage.sqlite.unavailable"),
		1,
	);
}

function protect<T>(operation: () => T): T {
	try {
		return operation();
	} catch (error) {
		if (error instanceof StorageError) throw error;
		const code = (error as NodeJS.ErrnoException)?.code ?? "";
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

function inspect(path: string, legacy: string) {
	const directory = dirname(path);
	const dir = entry(directory);
	if (!dir) return;
	if (!dir.isDirectory() || dir.uid !== process.getuid?.()) unavailable();
	if (entry(join(directory, legacy)))
		throw new StorageError(
			"STORAGE_UNAVAILABLE",
			t("storage.sqlite.legacy"),
			1,
		);
	let file = entry(path);
	// A concurrent first publication briefly has both the staging and final
	// names. Never open a file that is still linked elsewhere.
	if (file?.nlink === 2) {
		Bun.sleepSync(1);
		file = entry(path);
	}
	if (entry(`${path}-wal`) || entry(`${path}-shm`)) unavailable();
	const journal = entry(`${path}-journal`);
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

function configure(db: Database, mode: OpenMode | "probe") {
	// A command reader may arrive during the exclusive part of a checkpoint
	// flush. Let SQLite wait for that commit before any browser dispatch.
	// Keep the daemon's write path (including its mode probe) short.
	db.run(
		mode === "read" || mode === "recover"
			? sql`PRAGMA busy_timeout=500`
			: sql`PRAGMA busy_timeout=50`,
	);
	// A read-only WAL connection can create -shm and -wal on Linux. Use
	// SQLite's private WAL index mode before any schema access. In DELETE
	// mode a reader still takes a shared lock, released when we close it.
	if (mode === "read" || mode === "probe")
		db.run(sql`PRAGMA locking_mode=EXCLUSIVE`);
	db.run(
		sql`PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL`,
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

function connect<T>(
	path: string,
	schema: string,
	mode: OpenMode,
	run: (db: Database) => T,
): T {
	using db = new Database(path, mode === "read" ? readOnly : readWrite);
	configure(db, mode);
	const work = db.transaction(() => {
		if (mode === "create") {
			db.run(schema);
			db.run(sql`PRAGMA user_version=1`);
		} else {
			const objects = db
				.query(sql`SELECT sql FROM sqlite_schema LIMIT 2`)
				.values();
			if (
				objects.length !== 1 ||
				objects[0]?.[0] !== schema ||
				db.query(sql`PRAGMA user_version`).values()[0]?.[0] !== 1 ||
				db.query(sql`PRAGMA quick_check(1)`).values()[0]?.[0] !== "ok"
			)
				unavailable();
		}
		return run(db);
	});
	return mode === "read" || mode === "recover"
		? work.deferred()
		: work.immediate();
}

// Only a closed database containing its first committed row becomes visible.
// link() publishes without replacement, even when several processes race.
function create(
	path: string,
	legacy: string,
	schema: string,
	run: (db: Database) => void,
) {
	const directory = ensurePrivateDirectory(dirname(path));
	const temp = `${path}.${randomUUID()}`;
	writeFileSync(temp, "", { mode: 0o600, flag: "wx" });
	try {
		connect(temp, schema, "create", run);
		checkFile(lstatSync(temp));
		if (inspect(path, legacy)) conflict();
		try {
			linkSync(temp, path);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST") conflict();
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
}

export function singleton<Row extends { revision: number | string }>(
	location: string,
	legacy: string,
	schema: string,
	read: (db: Database) => Row,
) {
	function write(
		expected: Row["revision"] | null,
		statement: string,
		values: string[],
	) {
		function apply(db: Database) {
			if (db.run(statement, values).changes !== 1) unavailable();
		}
		protect(() => {
			const path = checkedPath(location);
			const mode = inspect(path, legacy);
			if (!mode) {
				if (expected !== null) conflict();
				return create(path, legacy, schema, apply);
			}
			if (expected === null) {
				connect(path, schema, mode, read);
				conflict();
			}
			// Merely asking a writable connection for the mode of a foreign
			// WAL database can create -shm and -wal. Probe it read-only first.
			if (mode === "read") {
				using probe = new Database(path, readOnly);
				configure(probe, "probe");
			}
			// BEGIN IMMEDIATE protects the revision check and mutation together.
			connect(path, schema, "write", (db) => {
				if (read(db).revision !== expected) conflict();
				apply(db);
			});
		});
	}

	return {
		location,
		read() {
			return protect(() => {
				const path = checkedPath(location);
				const mode = inspect(path, legacy);
				return mode ? connect(path, schema, mode, read) : null;
			});
		},
		insert(statement: string, ...values: string[]) {
			write(null, statement, values);
		},
		update(expected: Row["revision"], statement: string, ...values: string[]) {
			if (expected == null) conflict();
			write(expected, statement, values);
		},
	};
}
