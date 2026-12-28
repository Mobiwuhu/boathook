import {
	accessSync,
	chmodSync,
	constants,
	mkdirSync,
	mkdtempSync,
	readlinkSync,
	renameSync,
	rmdirSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { t, withLanguage } from "@boathook/i18n";
import {
	inspectProcess,
	signalProcess,
} from "../../packages/core/src/runtime/process-identity.ts";
import { withPathLock } from "../../packages/core/src/session/lock.ts";
import { isSessionId } from "../../packages/core/src/session/paths.ts";
import { ensurePrivateDirectory } from "../../packages/core/src/storage/files.ts";
import { stateRoot } from "../../packages/core/src/storage/paths.ts";
import { importLegacyDatabase } from "../../packages/core/src/storage/sqlite/upgrade.ts";
import { backupDirectory } from "./backups.ts";
import type { MigrationHost } from "./index.ts";
import {
	check,
	entries,
	type Inventory,
	json,
	owned,
	plugins,
	prepareSettings,
	type Records,
	Refusal,
	records,
	settings,
	stat,
	validatePlugins,
	verify,
} from "./records.ts";

// The release installer holds locks/install.lock. Also fence the 9.x installer,
// cleanup worker, pending launches and updates to the old catalogs and profiles.
function locked<T>(paths: string[], run: () => Promise<T>): Promise<T> {
	const next = paths.pop();
	return next ? withPathLock(next, () => locked(paths, run), 0) : run();
}
function oldLocks(root: string, data: Records) {
	const run = owned(join(root, "run"), true);
	const locks = [
		join(root, "releases", ".install.lock"),
		join(run, "retention-sweep.lock"),
		join(run, "retention.lock"),
		join(run, "session-admission.lock"),
	];
	if (stat(join(root, "plugins")))
		locks.push(join(owned(join(root, "plugins"), true), "install.lock"));
	if (data.sessions.length) {
		const base = owned(join(run, "session-locks"), true);
		for (const { key } of data.sessions) locks.push(join(base, key));
	}
	if (data.templates.length) {
		const base = owned(join(run, "templates"), true);
		locks.push(join(base, "catalog.lock"));
		for (const { key } of data.templates)
			locks.push(
				join(base, `${key}.edit.lock`),
				join(base, `${key}.profiles.lock`),
			);
	}
	return locks.reverse();
}
function stopped(root: string, ignored: Set<string>) {
	const run = join(root, "run");
	for (const key of entries(run).filter(isSessionId)) {
		if (ignored.has(key)) continue;
		const dir = owned(join(run, key), true);
		check(
			!["process.json", "starting.json", "daemon.sock", "daemon.token"].some(
				(file) => stat(join(dir, file)),
			),
		);
	}
	const file = join(run, "retention.json");
	if (!stat(file)) return;
	const worker = json(file);
	check(
		Number.isSafeInteger(worker.pid) &&
			worker.pid > 0 &&
			typeof worker.id === "string" &&
			/^[a-f0-9-]{36}$/.test(worker.id),
	);
	return { pid: worker.pid as number, id: worker.id as string };
}
function backup(root: string, work: string, previous: string) {
	const file = join(work, "previous.tar");
	symlinkSync(previous, join(work, "previous-entry"));
	const items = [
		"config.json",
		"run",
		"sessions",
		"templates",
		"plugins",
	].filter((key) => stat(join(root, key)));
	const tar = (...args: string[]) =>
		check(
			Bun.spawnSync(["tar", ...args], {
				stdin: "ignore",
				stdout: "ignore",
				stderr: "ignore",
				env: { ...process.env, COPYFILE_DISABLE: "1", TAR_OPTIONS: undefined },
			}).success,
			t("release.migration.backupFailed"),
		);
	tar("-cf", file, "-C", root, ...items, "-C", work, "previous-entry");
	chmodSync(file, 0o600);
	tar("-tf", file);
	return file;
}
function cleanSource(root: string, archive: string) {
	check(
		!stat(archive) &&
			![
				"boathook.db",
				"boathook.db-journal",
				"boathook.db-wal",
				"boathook.db-shm",
				"settings.sqlite",
				"state.sqlite",
			].some((name) => stat(join(root, name))),
		t("release.migration.mixed"),
	);
}

// A failure before publication reverses only our own moves. If another owner
// claims a path, preserve the recovery directory rather than overwrite it.
async function publish(
	host: MigrationHost,
	root: string,
	previous: string,
	archive: string,
	source: string,
	current: Inventory,
	data: Records,
	installed: Awaited<ReturnType<typeof plugins>>,
) {
	const work = join(root, ".json-upgrade");
	const stage = join(work, "prepared");
	const changes: [string, string][] = [];
	function move(from: string, to: string) {
		check(!stat(to));
		renameSync(from, to);
		changes.push([from, to]);
	}
	const worker = stopped(root, data.ignored);
	ensurePrivateDirectory(root);
	mkdirSync(work, { mode: 0o700 });
	let recover = false;
	let createdBackups = false;
	let linkStage: string | undefined;
	try {
		mkdirSync(stage, { mode: 0o700 });
		importLegacyDatabase(stage, source, data);
		verify(stage, source, data);
		const tar = backup(root, work, previous);
		createdBackups = !stat(dirname(archive));
		backupDirectory(root, true);
		cleanSource(root, archive);
		check(readlinkSync(host.entry) === previous && settings(root) === source);
		check(isDeepStrictEqual(await plugins(root), installed));
		// The archive may take minutes. Revalidate the input while still holding
		// every legacy lock, immediately before taking the old entry offline.
		check(
			isDeepStrictEqual(records(root, current, true), data) &&
				isDeepStrictEqual(stopped(root, data.ignored), worker),
		);
		// The command directory may be a separate mount. Keep the original
		// symlink on its own filesystem so rollback can rename the same inode.
		let savedEntry = join(work, "saved-entry");
		try {
			move(host.entry, savedEntry);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
			linkStage = mkdtempSync(join(dirname(host.entry), ".boathook-link-"));
			savedEntry = join(linkStage, "saved-entry");
			move(host.entry, savedEntry);
		}
		check(readlinkSync(savedEntry) === previous);
		move(tar, archive);
		if (stat(join(root, "config.json")))
			move(join(root, "config.json"), join(work, "config.json"));
		for (const { key, dir, tabs } of data.sessions) {
			for (const file of [
				"session.json",
				"stopped-usage.json",
				...(tabs ? ["tabs.json"] : []),
			])
				move(join(dir, file), join(work, `${key}-${file}`));
		}
		// Profiles, logs, artifacts and plugin slots stay on the same filesystem.
		for (const { key, saved, profile } of data.templates) {
			move(profile, join(root, "templates", saved.version));
			move(join(root, "templates", key), join(work, key));
		}
		const run = join(root, "run");
		const files = entries(run);
		if (files.some((key) => data.ignored.has(key))) {
			// Keep unrecognized sessions' runtime files at their original paths.
			mkdirSync(join(work, "run"), { mode: 0o700 });
			for (const file of files) {
				if (!data.ignored.has(file))
					move(join(run, file), join(work, "run", file));
			}
		} else move(run, join(work, "run"));
		move(join(stage, "boathook.db"), join(root, "boathook.db"));
		verify(root, source, data);
		await host.activate();
	} catch (error) {
		if (changes.length) {
			try {
				check(!stat(host.entry));
				for (const [from, to] of changes.reverse()) {
					check(!stat(from));
					renameSync(to, from);
				}
			} catch {
				recover = true;
				throw new Refusal(
					t("installer.interruptedMigration").replace(
						"%s",
						linkStage ? [work, linkStage].join(", ") : work,
					),
				);
			}
		}
		throw error;
	} finally {
		if (!recover) {
			if (createdBackups && !stat(archive)) {
				try {
					rmdirSync(dirname(archive));
				} catch {
					// Never remove unrelated files created during rollback.
				}
			}
			for (const directory of [work, linkStage]) {
				if (!directory) continue;
				try {
					rmSync(directory, { recursive: true });
				} catch {
					console.warn(t("release.migration.cleanup", { work: directory }));
				}
			}
		}
	}
	// A committed switch must never be undone due to a stale worker PID.
	if (worker) {
		try {
			const old = inspectProcess(worker.pid);
			if (
				old?.hasArgument("--boathook-retention") &&
				old.hasArgument(worker.id)
			)
				signalProcess(worker.pid, "SIGTERM");
		} catch {
			console.warn(t("session.retentionWorker.oldCleanupProcessWillExitNext"));
		}
	}
	console.log(t("release.migration.done", { archive }));
}

async function upgrade(host: MigrationHost) {
	const root = owned(stateRoot(), true);
	const previous = readlinkSync(host.entry);
	const version = basename(dirname(dirname(previous)));
	const releases = owned(join(root, "releases"), true);
	const expected = join(
		owned(join(releases, version), true),
		"bin",
		"boathook",
	);
	check(
		/^9\.[567]\.0$/.test(version) &&
			previous === expected &&
			previous !== host.target &&
			!stat(join(root, ".json-upgrade")),
		t("installer.jsonEntry"),
	);
	owned(dirname(expected), true);
	owned(expected);
	const archive = join(backupDirectory(root), "legacy.tar");
	cleanSource(root, archive);
	const { manifest } = host;
	check(
		host.target === join(releases, manifest.version, "bin", "boathook") &&
			Bun.semver.order(manifest.version, version) > 0,
		t("installer.jsonEntry"),
	);
	check(!manifest.plugins.length, t("release.migration.standalone"));
	for (const name of ["run", "sessions", "templates", "plugins"]) {
		const path = join(root, name);
		if (stat(path)) owned(path, true);
	}
	const from = (await host.previousCommand(previous, "version")) as {
		version: string;
	};
	check(
		from.version.startsWith(`boathook ${version} `),
		t("installer.jsonEntry"),
	);
	const source = settings(root);
	const config = prepareSettings(source);
	await withLanguage(config.language, async () => {
		const inventory = await host.sessionInventory(previous);
		const before = records(root, inventory, false);
		const identity = stat(host.entry);
		check(identity);
		check(identity.isSymbolicLink() && readlinkSync(host.entry) === previous);
		accessSync(dirname(host.entry), constants.W_OK | constants.X_OK);
		const installed = await plugins(root);
		await validatePlugins(config, before, installed);
		const noCheckpoint = before.sessions
			.filter((s) => !s.tabs)
			.map((s) => s.record.name);
		let notice = t("release.migration.summary", {
			version,
			archive,
			sessions: before.sessions.length,
			templates: before.templates.length,
			plugins: installed.size,
			tabs: before.sessions.reduce(
				(count, row) => count + (row.tabs?.tabs.length ?? 0),
				0,
			),
		});
		if (noCheckpoint.length)
			notice +=
				"\n" +
				t("release.migration.noCheckpoint", { names: noCheckpoint.join("、") });
		if (host.mode === "--dry-run") return console.log(notice);
		owned(host.target);
		check(
			identity.ino === stat(host.entry)?.ino &&
				readlinkSync(host.entry) === previous,
		);
		await host
			.stopForUpgrade(previous, host.mode, {
				notice,
				sessions: inventory,
			})
			.catch((error: Error) => {
				throw new Refusal(error.message);
			});
		const current = await host.sessionInventory(previous);
		await locked(oldLocks(root, before), async () => {
			check(
				identity.ino === stat(host.entry)?.ino &&
					readlinkSync(host.entry) === previous,
			);
			const data = records(root, current, true);
			check(
				isDeepStrictEqual(data.templates, before.templates) &&
					isDeepStrictEqual(
						data.sessions.map((s) => [s.record, !!s.tabs]),
						before.sessions
							.filter((s) => !data.ignored.has(s.key))
							.map((s) => [s.record, !!s.tabs]),
					) &&
					settings(root) === source,
			);
			await publish(
				host,
				root,
				previous,
				archive,
				source,
				current,
				data,
				installed,
			);
		});
	});
}
export async function migrate(host: MigrationHost) {
	process.umask(0o077);
	try {
		await upgrade(host);
	} catch (error) {
		// Untrusted JSON fragments, old command output and plugin exceptions may
		// contain secrets. Only display deliberate diagnostics from the installer.
		if (error instanceof Refusal) throw error;
		throw new Refusal(t("release.migration.invalid"));
	}
}
