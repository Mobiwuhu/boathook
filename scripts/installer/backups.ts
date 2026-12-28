import { accessSync, constants, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { t } from "@boathook/i18n";
import { inspectBackup } from "../../packages/core/src/storage/sqlite/upgrade.ts";
import { check, Refusal, stat } from "./records.ts";

export function backupPaths(root: string, version: number) {
	const directory = join(root, "backups");
	return {
		directory,
		backup: join(directory, "previous.db"),
		pending: join(directory, `.pending-v${version}.db`),
	};
}

// Check the destination before stopping sessions. Only publication creates it.
export function backupDirectory(root: string, create = false) {
	const directory = join(root, "backups");
	const info = stat(directory);
	if (info) {
		check(
			info.isDirectory() &&
				info.uid === process.getuid?.() &&
				(info.mode & 0o7777) === 0o700 &&
				info.dev === stat(root)?.dev,
			t("release.database.unsafeBackup", { directory }),
		);
	} else if (create) mkdirSync(directory, { mode: 0o700 });
	accessSync(
		info || create ? directory : root,
		constants.W_OK | constants.X_OK,
	);
	return directory;
}

// The installer lock serializes rotation. Keep the last successful snapshot
// until the new database and command entry have both been verified.
export function planBackup(root: string, target: number, source?: number) {
	const { directory, backup, pending } = backupPaths(root, target);
	backupDirectory(root);
	const prior = stat(backup);
	const unsafe = t("release.database.unsafeBackup", { directory });
	const inspect = (path: string) => {
		try {
			return inspectBackup(path);
		} catch {
			throw new Refusal(unsafe);
		}
	};
	const staged = stat(pending) && inspect(pending);
	const from = source ?? staged?.version;
	check(
		from && from < target && (!prior || inspect(backup).version < from),
		unsafe,
	);
	return {
		directory,
		backup,
		pending,
		verify(image: Buffer) {
			if (staged) check(staged.image.equals(image), unsafe);
		},
		publish() {
			backupDirectory(root);
			const current = stat(backup);
			check(
				current?.ino === prior?.ino && current?.ctimeMs === prior?.ctimeMs,
				unsafe,
			);
			check(inspect(pending).version === from, unsafe);
			renameSync(pending, backup);
		},
	};
}
