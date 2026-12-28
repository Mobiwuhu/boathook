import type { Database } from "bun:sqlite";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import type { CleanupState } from "../contract.ts";
import { ensurePrivateDirectory } from "../files.ts";
import { saveCleanup } from "../sqlite.ts";
import {
	conflict,
	database,
	installedVersion,
	protect,
	sql,
	unavailable,
	validateSchema,
} from "./database.ts";
import { advance, type Migration, migrations, schemaAt } from "./migrations.ts";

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

	const target = schemaAt(steps);
	function apply(db: Database) {
		advance(db, steps, source.version);
		validateSchema(db, target);
		if (
			db.query(sql`PRAGMA integrity_check(1)`).values()[0]?.[0] !== "ok" ||
			db.query(sql`PRAGMA foreign_key_check`).get()
		)
			unavailable();
	}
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
					writeFileSync(backup, image, {
						flag: "wx",
						mode: 0o600,
						flush: true,
					});
					if (!readFileSync(backup).equals(image)) unavailable();
					apply(db);
					saveCleanup(db, cleanup);
					switchEntry();
				},
				"upgrade",
			);
		},
	};
}
