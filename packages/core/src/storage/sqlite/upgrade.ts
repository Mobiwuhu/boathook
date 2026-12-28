import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import type { SessionRecord } from "../../session/store.ts";
import type { TabSnapshot } from "../../session/tab-state.ts";
import type { CleanupState, TemplateSnapshot } from "../contract.ts";
import { ensurePrivateDirectory } from "../files.ts";
import { saveCleanup } from "../sqlite.ts";
import {
	checkFile,
	conflict,
	database,
	installedVersion,
	protect,
	sql,
	unavailable,
	validateSchema,
	versionOf,
} from "./database.ts";
import { advance, type Migration, migrations, schemaAt } from "./migrations.ts";

function upgradeSteps(steps: readonly Migration[], from: number) {
	const target = schemaAt(steps);
	return function apply(db: Database) {
		advance(db, steps, from);
		validateSchema(db, target);
		if (
			db.query(sql`PRAGMA integrity_check(1)`).values()[0]?.[0] !== "ok" ||
			db.query(sql`PRAGMA foreign_key_check`).get()
		)
			unavailable();
	};
}

// The JSON importer owns one frozen write format. New columns and backfills
// belong to the same numbered SQL steps as every other upgrade from V1.
export function importLegacyDatabase(
	stage: string,
	source: string,
	data: {
		sessions: {
			key: string;
			record: SessionRecord;
			tabs: TabSnapshot | null;
			usage: string | null;
		}[];
		templates: { key: string; saved: TemplateSnapshot }[];
	},
	steps: readonly Migration[] = migrations,
) {
	const apply = upgradeSteps(steps, 1);
	database(stage, schemaAt(steps, 1)).write(true, (db) => {
		db.run(sql`INSERT INTO settings(id,revision,source) VALUES(1,1,?)`, [
			source,
		]);
		for (const { key, saved } of data.templates) {
			db.run(
				sql`INSERT INTO templates(key,name,version,url,state,saved_at) VALUES(?,?,?,?,?,?)`,
				[
					key,
					saved.name,
					saved.version,
					saved.url ?? null,
					saved.state,
					saved.savedAt,
				],
			);
		}
		for (const { key, record, tabs, usage } of data.sessions) {
			if (!usage) unavailable();
			db.run(
				sql`INSERT INTO sessions(id,key,name,revision,config,template,template_version,tabs,last_used_at,created_at)
				VALUES(?,?,?,?,?,?,?,?,?,?)`,
				[
					randomUUID(),
					key,
					record.name,
					randomUUID(),
					JSON.stringify(record.config),
					record.template ?? null,
					record.templateVersion ?? null,
					tabs === null ? null : JSON.stringify(tabs),
					usage,
					new Date().toISOString(),
				],
			);
		}
		apply(db);
	});
}

function readBackup(path: string) {
	checkFile(lstatSync(path));
	return readFileSync(path);
}

// Verify a private copy in memory. Opening the backup path with SQLite could
// create journal files or perform recovery on the only remaining old copy.
export function inspectBackup(path: string) {
	return protect(() => {
		const image = readBackup(path);
		using db = Database.deserialize(image);
		db.run(sql`PRAGMA trusted_schema=OFF`);
		const version = versionOf(db);
		validateSchema(db, schemaAt(migrations, version));
		return { version, image };
	});
}

// Release-only. The source remains the same inode throughout the upgrade.
export function databaseUpgrade(
	root: string,
	steps: readonly Migration[] = migrations,
) {
	const from = installedVersion(root);
	const to = steps.length;
	if (from === undefined || from === to) return;
	if (from < 1 || from > to)
		throw new CommandError(
			"STORAGE_UNAVAILABLE",
			t("release.database.unsupported", { from, to }),
			1,
		);
	const source = schemaAt(steps, from);
	const store = database(root, source);
	const snapshot = () => store.read((db) => db.serialize()) ?? unavailable();
	store.read(() => true) ?? unavailable();

	const apply = upgradeSteps(steps, from);
	return {
		from,
		to,
		snapshot,
		stage(image: Buffer, directory: string) {
			const path = join(ensurePrivateDirectory(directory), "boathook.db");
			protect(() => writeFileSync(path, image, { flag: "wx", mode: 0o600 }));
			database(directory, source).write(false, apply);
		},
		commit(
			image: Buffer,
			backup: string,
			cleanup: CleanupState,
			switchEntry: () => undefined,
		) {
			store.write(
				false,
				(db) => {
					// A command may have written after rehearsal. Never replace a newer checkpoint.
					if (
						!db.serialize().equals(image) ||
						db.query(sql`SELECT 1 FROM session_runtime LIMIT 1`).get()
					)
						conflict();
					// A retry may reuse only the exact image verified under this lock.
					const prior = lstatSync(backup, { throwIfNoEntry: false });
					if (prior?.ino === lstatSync(store.location).ino) unavailable();
					if (!prior)
						writeFileSync(backup, image, {
							flag: "wx",
							mode: 0o600,
							flush: true,
						});
					if (!readBackup(backup).equals(image)) unavailable();
					apply(db);
					saveCleanup(db, cleanup);
					switchEntry();
				},
				"upgrade",
			);
		},
	};
}
