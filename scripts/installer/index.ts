import { lstatSync, readSync, writeFileSync } from "node:fs";
import { rename, symlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isatty } from "node:tty";
import {
	applyLocalConfig,
	exportLocalConfig,
	readLocalConfig,
	withLocalConfig,
} from "@boathook/core/config";
import { getLanguage, t } from "@boathook/i18n";
import { installedPlugins } from "../../packages/core/src/plugins/catalog.ts";
import { installPlugin } from "../../packages/core/src/plugins/install.ts";
import { profileNameSchema } from "../../packages/core/src/session/name.ts";
import { stateRoot } from "../../packages/core/src/storage/paths.ts";
import { assertUpgradeCompatibility } from "./compatibility.ts";
import { migrate } from "./migrate.ts";
import { Refusal } from "./records.ts";
import { activateRetention } from "./retention.ts";
import { probeDatabase, upgradeDatabase } from "./upgrade-db.ts";

type RunningSession = { name: string; state: "running"; pid: number };
export type Session =
	| RunningSession
	| {
			name: string;
			state: "stopped" | "starting" | "unknown";
			lastUsedAt?: string | null;
	  };

const env: NodeJS.ProcessEnv = { ...process.env, BOATHOOK_SESSION: "" };
delete env.BUN_BE_BUN;

function isSession(value: unknown): value is Session {
	if (!value || typeof value !== "object") return false;
	const { name, state, pid } = value as Record<string, unknown>;
	return (
		profileNameSchema.safeParse(name).success &&
		(state === "stopped" ||
			state === "starting" ||
			state === "unknown" ||
			(state === "running" &&
				typeof pid === "number" &&
				Number.isSafeInteger(pid) &&
				pid > 0))
	);
}

async function previousCommand(
	entry: string,
	...args: string[]
): Promise<unknown> {
	if (!entry)
		throw new Error(
			t("release.installUpgrade.couldNotFindPreviousCommandEntry"),
		);
	const child = Bun.spawn([entry, "--json", ...args], {
		env,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [code, output, errors] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	let result: {
		ok?: boolean;
		data?: unknown;
		error?: { message?: string };
	} | null;
	try {
		result = JSON.parse(output);
	} catch {
		throw new Error(
			errors.trim() || t("release.installUpgrade.previousInvalidReply"),
		);
	}
	if (code !== 0 || result?.ok !== true)
		throw new Error(
			result?.error?.message ??
				(errors.trim() || t("release.installUpgrade.previousCommandFailed")),
		);
	return result.data;
}

async function sessionInventory(entry: string): Promise<Session[]> {
	const sessions = await previousCommand(entry, "session", "list");
	if (!Array.isArray(sessions) || !sessions.every(isSession))
		throw new Error(
			t("release.installUpgrade.oldReturnedAnInvalidSessionList"),
		);
	const starting = sessions.find(({ state }) => state === "starting");
	if (starting)
		throw new Refusal(t("release.database.pending", { name: starting.name }));
	const unknown = sessions.filter(({ state }) => state === "unknown");
	if (unknown.length)
		throw new Error(
			t("release.installUpgrade.unableConfirmSessionStatus") +
				unknown.map(({ name }) => name).join("、") +
				t("release.installUpgrade.pleaseConfirmTheseSessionsHaveStopped"),
		);
	return sessions;
}

function runningSessions(sessions: Session[]) {
	return sessions.filter(
		(session): session is RunningSession => session.state === "running",
	);
}

function confirm(names: string, notice?: string): boolean {
	writeFileSync(
		"/dev/tty",
		notice
			? t("release.migration.prompt", {
					notice,
					names: names || t("release.installUpgrade.none"),
				})
			: t("release.installUpgrade.closingRunningSessionsBrowserProfilesAnd", {
					names,
				}),
	);
	// A piped install reopens /dev/tty as stdin. On macOS kqueue cannot
	// watch that device, so read a single bounded terminal line directly.
	const line = Buffer.alloc(128);
	const size = readSync(0, line, 0, line.length, null);
	return /^[ \t]*y(es)?[ \t]*\r?\n$/i.test(line.toString("utf8", 0, size));
}

// The installed executable owns its daemons. Resolve its management paths
// from its own catalog before stopping the first approved process.
async function shutdownCommands(entry: string) {
	const catalog = (await previousCommand(entry, "--llms-full")) as {
		commands?: { name: string }[];
	};
	function resolve(action: string) {
		const matches = catalog.commands?.filter(
			({ name }) => name === action || name === `session ${action}`,
		);
		if (matches?.length !== 1 || !matches[0])
			throw new Error(
				t("release.installUpgrade.cannotDetermineInstalledCommand", { action }),
			);
		return matches[0].name.split(" ");
	}
	return { status: resolve("status"), stop: resolve("stop") };
}

async function stopForUpgrade(
	entry: string,
	mode: string,
	migration?: { notice: string; sessions: Session[] },
) {
	const running = runningSessions(
		migration?.sessions ?? (await sessionInventory(entry)),
	);
	if (!running.length && !migration) return;
	const names = running.map(({ name }) => name).join("、");
	if (mode === "--check-stopped")
		throw new Error(
			t("release.installUpgrade.sessionsAreStillRunningOldVersion", { names }),
		);
	if (mode !== "--yes") {
		if (!isatty(0))
			throw new Error(
				migration
					? t("release.migration.noninteractive", {
							notice: migration.notice,
							names: names || t("release.installUpgrade.none"),
						})
					: t("release.installUpgrade.upgradeRequiresClosingSessions") +
							names +
							t("release.installUpgrade.pleasePassYesConfirmOrStop"),
			);
		if (!confirm(names, migration?.notice))
			throw new Error(
				t("release.installUpgrade.upgradeCancelledContinuingCurrentVersion"),
			);
	}

	const approved = new Map(running.map(({ name, pid }) => [name, pid]));
	const current = runningSessions(await sessionInventory(entry));
	if (current.some(({ name, pid }) => approved.get(name) !== pid))
		throw new Error(
			t("release.installUpgrade.runningSessionsHaveChangedPleaseRerun"),
		);
	if (!current.length) return;
	const commands = await shutdownCommands(entry);
	const stopped: string[] = [];
	for (const { name, pid } of current) {
		try {
			const session = await previousCommand(entry, ...commands.status, name);
			if (
				!isSession(session) ||
				session.name !== name ||
				session.state === "unknown" ||
				session.state === "starting"
			)
				throw new Error(
					t("release.installUpgrade.unableConfirmCurrentSessionStatus"),
				);
			let receipt: unknown;
			if (session.state === "running") {
				if (session.pid !== pid)
					throw new Error(
						t("release.installUpgrade.sessionHasBeenReopenedPleaseConfirm", {
							name,
						}),
					);
				receipt = await previousCommand(entry, ...commands.stop, name);
			}
			stopped.push(name);
			if (
				receipt &&
				typeof receipt === "object" &&
				"checkpoint" in receipt &&
				receipt.checkpoint === "retained"
			)
				throw new Error(
					t("release.installUpgrade.sessionHasExitedAndPreservedPreviously"),
				);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const pending = current
				.filter(({ name }) => !stopped.includes(name))
				.map(({ name }) => name);
			throw new Error(
				t("release.installUpgrade.session") +
					name +
					t("release.installUpgrade.notProperlyShutDownOldVersion") +
					message +
					t("release.installUpgrade.stopped") +
					(stopped.join("、") || t("release.installUpgrade.none")) +
					t("release.installUpgrade.notYetConfirmedStopped") +
					pending.join("、"),
			);
		}
	}
}

async function initializeSettings(entry: string) {
	if ((await exportLocalConfig()).revision !== 0) return;
	// A missing source is valid for a source checkout. Reinstalling must
	// never opt an existing session into automatic removal.
	if (
		[entry, join(stateRoot(), "sessions")].some((path) =>
			lstatSync(path, { throwIfNoEntry: false }),
		)
	) {
		console.warn(t("release.installUpgrade.keptUnconfigured"));
		return;
	}
	const source = `{
  "language": "en",
  "browser": {
    // ${t("release.installUpgrade.networkChecks")}
    "args": ["--disable-features=LocalNetworkAccessChecks"]
  },
  "session": {
    // ${t("release.installUpgrade.stopRule")}
    "stopIfIdleFor": "1d",
    // ${t("release.installUpgrade.deletionRule")}
    "deleteIfIdleFor": "7d"
  }
}
`;
	applyLocalConfig(source, 0);
	console.log(t("installer.configCreated"));
	console.log(t("installer.newSessionNetworkChecks"));
}

async function activate(entry: string, target: string, source?: string) {
	if (!entry || !target)
		throw new Error(t("release.installUpgrade.missingEntrySwitch"));
	await activateRetention(entry, source ?? target, async () => {
		await initializeSettings(entry);
		const link = Bun.spawn(
			[
				"bash",
				join(process.cwd(), "scripts", "install-entry.sh"),
				target,
				...(source ? [source] : []),
			],
			{
				env: { ...env, installer_language: getLanguage() },
				stdout: "inherit",
				stderr: "inherit",
			},
		);
		if ((await link.exited) !== 0)
			throw new Error(t("release.installUpgrade.failedSwitchEntry"));
	});
}

type PackageManifest = {
	version: string;
	platform: string;
	bun: string;
	chrome: { version: string; url: string; sha256: string; directory: string };
	ffmpeg: {
		url: string;
		sha256: string;
		directory: string;
		executable: string;
	};
	plugins: { id: string; version: string; file: string }[];
};

function packageManifest(): Promise<PackageManifest> {
	return Bun.file("manifest.json").json();
}

async function printManifest(noPlugins: string) {
	const { version, platform, bun, chrome, ffmpeg, plugins } =
		await packageManifest();
	console.log(
		[
			version,
			platform,
			chrome.version,
			chrome.url,
			chrome.sha256,
			chrome.directory,
			bun,
			plugins.map(({ id }) => id).join(", ") || noPlugins,
			ffmpeg.url,
			ffmpeg.sha256,
			ffmpeg.directory,
			ffmpeg.executable,
		].join("\n"),
	);
}

async function installBundledPlugins() {
	const { plugins } = await packageManifest();
	if (!plugins.length) return;
	const installed = await installedPlugins();
	for (const { id, version, file } of plugins) {
		if (!/^plugins\/[a-zA-Z0-9_.%+-]+\.tgz$/.test(file))
			throw new Error(t("installer.invalidPluginFile"));
		if (installed.get(id)?.version === version) continue;
		await installPlugin(resolve(file));
	}
}

export type MigrationHost = {
	manifest: Pick<PackageManifest, "version" | "plugins">;
	entry: string;
	target: string;
	mode: string;
	previousCommand: typeof previousCommand;
	sessionInventory: typeof sessionInventory;
	stopForUpgrade: typeof stopForUpgrade;
	activate: () => Promise<void>;
};

async function migrateState(
	operation: string,
	entry: string,
	target: string,
	mode: string,
) {
	const run = operation === "upgrade-db" ? upgradeDatabase : migrate;
	await run({
		manifest: await packageManifest(),
		entry,
		target,
		mode,
		previousCommand,
		sessionInventory,
		stopForUpgrade,
		async activate() {
			// The importer has taken the old link offline. Do not replace a new owner.
			await withLocalConfig(async () => {
				await readLocalConfig();
				await assertUpgradeCompatibility();
				await activateRetention(entry, target, () => symlink(target, entry));
			}, true);
		},
	});
}

export async function runReleaseInstaller([
	operation,
	first = "",
	second = "",
	source,
]: string[]) {
	try {
		if (operation === "manifest") return await printManifest(first);
		if (operation === "probe") return console.log(probeDatabase());
		if (operation === "migrate" || operation === "upgrade-db")
			return await migrateState(operation, first, second, source ?? "");
		if (operation === "rename") return await rename(first, second);
		await withLocalConfig(async () => {
			// Verify the candidate can read the settings before stopping sessions,
			// installing plugins or changing the entry point.
			await readLocalConfig();
			switch (operation) {
				case "language":
					return console.log(getLanguage());
				case "activate":
					return activate(first, second, source);
				case "plugins":
					return installBundledPlugins();
				case "inspect":
					return assertUpgradeCompatibility();
				case "stop":
					await assertUpgradeCompatibility();
					return stopForUpgrade(first, second);
				default:
					throw new Error(t("installer.usage"));
			}
		}, true);
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	}
}

if (import.meta.main) await runReleaseInstaller(Bun.argv.slice(2));
