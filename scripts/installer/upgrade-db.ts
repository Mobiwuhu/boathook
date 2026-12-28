import { randomUUID } from "node:crypto";
import {
	accessSync,
	constants,
	mkdtempSync,
	readlinkSync,
	renameSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { t } from "@boathook/i18n";
import { isCommandError } from "@boathook/plugin-sdk";
import {
	readLocalConfig,
	withLocalConfig,
} from "../../packages/core/src/config/local.ts";
import { withPathLock } from "../../packages/core/src/session/lock.ts";
import { retentionRegistry } from "../../packages/core/src/session/retention-worker.ts";
import type { CleanupState } from "../../packages/core/src/storage/contract.ts";
import { storage, withStorage } from "../../packages/core/src/storage/index.ts";
import {
	lockDirectory,
	stateRoot,
} from "../../packages/core/src/storage/paths.ts";
import { installedVersion } from "../../packages/core/src/storage/sqlite/database.ts";
import { databaseUpgrade } from "../../packages/core/src/storage/sqlite/upgrade.ts";
import { schema } from "../../packages/core/src/storage/sqlite.ts";
import { assertUpgradeCompatibility } from "./compatibility.ts";
import type { MigrationHost } from "./index.ts";
import { check, owned, Refusal, stat } from "./records.ts";
import { activateRetention } from "./retention.ts";

type Change = NonNullable<ReturnType<typeof databaseUpgrade>>;

// Redirect only database access. Profiles and installed plugin paths are still
// checked at their actual locations. No transaction spans a plugin or a prompt.
async function rehearse<T>(change: Change, run: (image: Buffer) => Promise<T>) {
	const image = change.snapshot();
	const stage = mkdtempSync(join(tmpdir(), "boathook-schema-"));
	const store = storage();
	try {
		change.stage(image, stage);
		return await withStorage(
			{
				settings: () => store.settings(stage),
				sessionKeys: () => store.sessionKeys(stage),
				session: (_, key) => store.session(stage, key),
				sessionInventory: () => store.sessionInventory(stage),
				templates: () => store.templates(stage),
			},
			() =>
				withLocalConfig(async () => {
					await readLocalConfig();
					return run(image);
				}, true),
		);
	} finally {
		try {
			rmSync(stage, { recursive: true });
		} catch {
			console.warn(t("release.migration.cleanup", { work: stage }));
		}
	}
}

// Discovery only reads the schema version. Read settings on the private
// rehearsal database, never with a newer schema against the original file.
export function probeDatabase() {
	const version = installedVersion(stateRoot());
	return version === undefined || version === schema.version
		? "current"
		: "upgrade-db";
}

async function upgrade(host: MigrationHost) {
	const root = stateRoot();
	const change = databaseUpgrade(root);
	check(change, t("release.database.entry"));
	const { entry, target, mode, manifest } = host;
	const active = readlinkSync(entry);
	// SQLite rolls an interrupted transaction back on open. If the process died
	// between rename and COMMIT, use the saved entry to resume with the old CLI.
	const rollback = join(
		dirname(entry),
		`.boathook-${manifest.version}.previous`,
	);
	const previous = active === target ? readlinkSync(rollback) : active;
	const releases = owned(join(root, "releases"), true);
	const version = basename(dirname(dirname(previous)));
	const original = stat(entry);
	check(original, t("installer.entryChanged"));
	check(
		original.isSymbolicLink() &&
			/^\d+\.\d+\.\d+$/.test(version) &&
			previous === join(releases, version, "bin/boathook") &&
			target === join(releases, manifest.version, "bin/boathook") &&
			Bun.semver.order(manifest.version, version) > 0,
		t("release.database.entry"),
	);
	owned(dirname(dirname(previous)), true);
	owned(dirname(previous), true);
	owned(previous);
	check(!manifest.plugins.length, t("release.migration.standalone"));
	accessSync(dirname(entry), constants.W_OK | constants.X_OK);
	const verifyEntry = () =>
		check(
			stat(entry)?.ino === original.ino && readlinkSync(entry) === active,
			t("installer.entryChanged"),
		);
	if (stat(rollback))
		check(
			stat(rollback)?.uid === process.getuid?.() &&
				readlinkSync(rollback) === previous,
			t("installer.entryChanged"),
		);
	const backup = join(root, `backup-v${change.from}-${Date.now()}.db`);
	await rehearse(change, async () => {
		const sessions = await host.sessionInventory(previous);
		await assertUpgradeCompatibility(sessions);
		const notice = t("release.database.summary", {
			from: change.from,
			to: change.to,
			backup,
		});
		if (mode === "--dry-run") return console.log(notice);
		owned(target);
		verifyEntry();
		try {
			await host.stopForUpgrade(previous, mode, { sessions, notice });
			await host.stopForUpgrade(previous, "--check-stopped");
		} catch (error) {
			if (error instanceof Error) throw new Refusal(error.message);
			throw error;
		}
	});
	if (mode === "--dry-run") return;
	const live = retentionRegistry();
	await rehearse(change, async (image) => {
		await assertUpgradeCompatibility([]);
		// Prepare the next worker on the copy under the normal handoff locks.
		await withPathLock(join(lockDirectory(), "session-admission.lock"), () =>
			activateRetention(
				entry,
				target,
				async (cleanup) => publish(change, image, cleanup),
				live,
			),
		);
		console.log(t("release.database.done", { backup, version: change.to }));
	});

	function publish(plan: Change, image: Buffer, cleanup: CleanupState) {
		verifyEntry();
		if (!stat(rollback)) symlinkSync(previous, rollback);
		const link = join(dirname(entry), `.boathook-link-${randomUUID()}`);
		let switched = active === target;
		let pending = false;
		try {
			if (!switched) {
				symlinkSync(target, link);
				pending = true;
			}
			plan.commit(image, backup, cleanup, () => {
				verifyEntry();
				if (!switched) {
					renameSync(link, entry);
					switched = true;
				}
			});
		} catch (error) {
			if (switched) {
				check(
					readlinkSync(entry) === target && readlinkSync(rollback) === previous,
					t("installer.entryChanged"),
				);
				renameSync(rollback, entry);
			} else {
				if (pending) rmSync(link, { force: true });
				clearRollback();
			}
			throw error;
		}
		clearRollback();
	}
	function clearRollback() {
		// A committed database and link must survive a cleanup failure.
		try {
			if (readlinkSync(rollback) === previous) rmSync(rollback);
		} catch {
			console.warn(t("release.migration.cleanup", { work: rollback }));
		}
	}
}
export async function upgradeDatabase(host: MigrationHost) {
	try {
		await upgrade(host);
	} catch (error) {
		if (error instanceof Refusal || isCommandError(error)) throw error;
		throw new Refusal(t("release.database.failed"));
	}
}
