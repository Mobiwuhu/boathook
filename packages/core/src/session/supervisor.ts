import { randomUUID } from "node:crypto";
import { closeSync, existsSync, openSync } from "node:fs";
import { mkdtemp, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { t } from "@boathook/i18n";
import { CommandError, isCommandError } from "@boathook/plugin-sdk";
import { readProfileLock } from "../browser/close.ts";
import { copyProfile } from "../browser/profile.ts";
import {
	type ConfigInput,
	changePluginState,
	configSummary,
	readLocalConfig,
	resolveConfig,
	type SessionConfig,
	validateConfigPlugins,
} from "../config/session.ts";
import { withPluginCatalogLock } from "../plugins/catalog.ts";
import { collectUnusedPluginPackages } from "../plugins/retention.ts";
import {
	compiledExecutable,
	releaseDirectory,
} from "../runtime/executables.ts";
import { instanceArgument } from "../runtime/process-identity.ts";
import { withTimeout } from "../runtime/timeout.ts";
import { ensurePrivateDirectory } from "../storage/files.ts";
import { withOrderedLocks, withPathLock } from "./lock.ts";
import { requireLogin } from "./login-check.ts";
import { type NavigationPlan, planNavigation } from "./navigation.ts";
import {
	prepareSessionDirectories,
	prepareSessionLock,
	type SessionPaths,
	sessionPaths,
} from "./paths.ts";
import {
	type PendingPluginReferences,
	withPendingPluginReferences,
} from "./plugin-references.ts";
import { DEFAULT_SESSION_IDLE_SECONDS } from "./process.ts";
import {
	clearAbandonedSocket,
	stopIfStillIdle,
	stopRunning,
	waitForBrowserShutdown,
} from "./recovery.ts";
import {
	profileInUse,
	requireSession,
	running,
	sessionActivity,
} from "./request.ts";
import { removalCandidate, sweepSessions } from "./retention.ts";
import { runRetentionWorker, scheduleRemoval } from "./retention-worker.ts";
import type { StartupResult } from "./startup.ts";
import {
	listSessionRecords,
	readSession,
	renameRecordDirectory,
	type SessionRecord,
	writeRecord,
} from "./store.ts";
import { readActiveTabUrl } from "./tab-state.ts";
import { deriveTemplate, isPendingLoginSession } from "./templates.ts";
import { isIdle, saveLastUsed } from "./usage.ts";

const daemonPrepareTimeoutMs = 30_000;
const browserStartTimeoutMs = 45_000;
const startupCleanupTimeoutMs = 5_000;
export const startLockWaitMs =
	daemonPrepareTimeoutMs + browserStartTimeoutMs + startupCleanupTimeoutMs;

export type StartOptions = Partial<
	Pick<SessionRecord, "url" | "headed" | "idleTimeout" | "template">
> & { pluginIds?: string[]; config?: ConfigInput; editingTemplate?: boolean };

async function withSessionLock<T>(
	paths: SessionPaths,
	run: () => Promise<T>,
	waitMs?: number,
) {
	function runWithPrivateDirectory() {
		if (existsSync(paths.dir)) ensurePrivateDirectory(paths.dir);
		return run();
	}
	return withPathLock(
		prepareSessionLock(paths),
		runWithPrivateDirectory,
		waitMs,
	);
}

function withSessionPluginReferences<T>(
	paths: SessionPaths,
	run: (references: PendingPluginReferences) => Promise<T>,
	waitMs?: number,
): Promise<T> {
	return withSessionLock(
		paths,
		() => withPendingPluginReferences(paths, run),
		waitMs,
	);
}

async function inspect(
	paths: SessionPaths,
	record: SessionRecord,
	{ allowUnknown = false, includeActiveCommand = false } = {},
) {
	const activity = await sessionActivity(paths).catch((error: unknown) => {
		if (allowUnknown && isCommandError(error) && error.code === "SESSION_BUSY")
			return undefined;
		throw error;
	});
	const active = activity?.instance;
	const { config, ...session } = record;
	return {
		...session,
		lastUsedAt: activity?.lastUsedAt ?? null,
		activeUrl: readActiveTabUrl(paths.statePath),
		config: { path: paths.sessionPath, ...configSummary(config) },
		state: active === undefined ? "unknown" : active ? "running" : "stopped",
		pid: active?.pid,
		...(active?.restartRequired && { restartRequired: true }),
		...(includeActiveCommand &&
			active?.activeCommand && { activeCommand: active.activeCommand }),
	} as const;
}

async function finishStart(
	paths: SessionPaths,
	record: SessionRecord,
	editingTemplate?: boolean,
) {
	if (!editingTemplate) {
		// A failed login check leaves the session running for the user to sign in.
		await scheduleRemoval();
		if (record.template && record.config.login)
			await requireLogin(record.name, record.config.login);
	}
	return inspect(paths, record);
}

export async function listSessions(onlyRunning: boolean, idleMs?: number) {
	const cutoff = idleMs === undefined ? undefined : Date.now() - idleMs;
	const records = await listSessionRecords();
	const sessions = await Promise.all(
		records.map((record) =>
			inspect(sessionPaths(record.name), record, {
				allowUnknown: true,
				includeActiveCommand: cutoff !== undefined,
			}),
		),
	);
	return sessions.filter(
		(s) =>
			(!onlyRunning || s.state === "running") &&
			(cutoff === undefined || isIdle(s, cutoff)),
	);
}

export async function sessionStatus(
	name: string,
	{ includeActiveCommand = true } = {},
) {
	const paths = sessionPaths(name);
	return inspect(paths, await requireSession(paths, name), {
		includeActiveCommand,
	});
}

async function launch(
	paths: SessionPaths,
	record: SessionRecord,
	references: PendingPluginReferences,
	navigation: () => NavigationPlan | Promise<NavigationPlan>,
): Promise<void> {
	const id = randomUUID();
	const args = compiledExecutable ? [] : [Bun.main];
	const release = releaseDirectory();
	const browsersPath = release && join(release, "browsers");
	const env: NodeJS.ProcessEnv = {
		...process.env,
		BOATHOOK_ARTIFACT_DIR: paths.artifactsPath,
	};
	if (browsersPath && existsSync(browsersPath))
		env.PLAYWRIGHT_BROWSERS_PATH = browsersPath;
	const log = openSync(paths.logPath, "a", 0o600);
	const prepared = Promise.withResolvers<StartupResult>();
	const ready = Promise.withResolvers<StartupResult>();
	let child: Bun.Subprocess;
	try {
		child = Bun.spawn(
			[
				process.execPath,
				...args,
				"--boathook-daemon",
				instanceArgument(paths.socketPath, id),
			],
			{
				detached: true,
				stdin: new TextEncoder().encode(JSON.stringify({ id, record })),
				stdout: log,
				stderr: log,
				env,
				ipc(message: StartupResult) {
					if (!message.ok || message.phase === "prepared")
						prepared.resolve(message);
					if (!message.ok || message.phase === "ready") ready.resolve(message);
				},
			},
		);
		child.unref();
	} finally {
		closeSync(log);
	}
	const exited = child.exited.then(() => undefined);
	async function waitFor(message: Promise<StartupResult>, timeout: number) {
		const result = await withTimeout(
			() => Promise.race([message, exited]),
			timeout,
		).catch(() => undefined);
		if (!result)
			throw new CommandError(
				"START_FAILED",
				t("session.supervisor.sessionStartupFailedPleaseCheck", {
					name: record.name,
					logPath: paths.logPath,
				}),
				1,
			);
		if (!result.ok)
			throw new CommandError(result.code, result.error, result.exitCode);
	}
	try {
		await references.trackLaunch({ id, pid: child.pid });
		await waitFor(prepared.promise, daemonPrepareTimeoutMs);
		const plan = await navigation();
		await clearAbandonedSocket(paths.socketPath);
		child.send(plan);
		await waitFor(ready.promise, browserStartTimeoutMs);
		child.disconnect();
	} catch (error) {
		if (child.exitCode === null) {
			child.kill("SIGTERM");
			await withTimeout(() => child.exited, startupCleanupTimeoutMs).catch(
				() => {},
			);
		}
		throw error;
	}
}

async function restartSession(
	paths: SessionPaths,
	record: SessionRecord,
	references: PendingPluginReferences,
	navigate: () => NavigationPlan,
	refreshConfig?: (saved: SessionConfig) => Promise<SessionConfig>,
): Promise<void> {
	const retry = Symbol("session config updated while restarting");
	let previous:
		| { record: SessionRecord; navigation: NavigationPlan }
		| undefined;

	async function stopAndPlan(): Promise<NavigationPlan> {
		const stopped = await stopRunning(paths);
		if (!stopped && !refreshConfig) return navigate();
		const saved = await requireSession(paths, record.name);
		if (stopped) {
			previous = {
				record: saved,
				navigation: planNavigation(paths.statePath, saved.url, false),
			};
		}
		if (refreshConfig) {
			const config = await refreshConfig(saved.config);
			if (config.revision !== record.config.revision) {
				record.config = config;
				throw retry;
			}
		}
		return navigate();
	}

	try {
		await launch(paths, record, references, stopAndPlan).catch(
			(error: unknown) => {
				if (error !== retry) throw error;
				return launch(paths, record, references, navigate);
			},
		);
	} catch (error) {
		if (!previous) throw error;
		const { record: saved, navigation } = previous;
		const recoveryMessage = await launch(
			paths,
			saved,
			references,
			() => navigation,
		).then(
			() => t("session.supervisor.restoredSessionUsingOriginalConfiguration"),
			() =>
				t("session.supervisor.failedRestoreOriginalSessionPleaseCheck", {
					logPath: paths.logPath,
				}),
		);
		const failure = isCommandError(error) ? error : undefined;
		const message = error instanceof Error ? error.message : String(error);
		throw new CommandError(
			failure?.code ?? "COMMAND_FAILED",
			/* i18n-technical: Machine-readable syntax or value */ `${message} ${recoveryMessage}`,
			failure?.exitCode ?? 1,
		);
	}
}

export async function startSession(
	name: string,
	options: StartOptions,
	restart = false,
) {
	const paths = sessionPaths(name);
	const local = await readLocalConfig();
	try {
		return await withSessionPluginReferences(
			paths,
			startLocked,
			startLockWaitMs,
		);
	} finally {
		if (options.config || options.pluginIds?.length)
			await collectUnusedPluginPackages();
	}

	async function startLocked(references: PendingPluginReferences) {
		const previous = restart
			? await requireSession(paths, name)
			: await readSession(paths.sessionPath);
		if (
			previous &&
			options.template &&
			previous.template !== options.template
		) {
			throw new CommandError(
				"TEMPLATE_MISMATCH",
				t("session.supervisor.thisSessionAlreadyHasSeparateProfile"),
			);
		}
		const selectPlugins = async (config: SessionConfig) => {
			if (!options.pluginIds?.length) return config;
			return references.resolve(async () => {
				let selected = config;
				for (const id of options.pluginIds ?? []) {
					selected = await changePluginState(selected, id, true);
				}
				return selected;
			}, config);
		};
		const input = options.config;
		const config = await selectPlugins(
			input
				? await references.resolve(
						() => resolveConfig(input, process.cwd(), local),
						previous?.config,
					)
				: (previous?.config ??
						(await resolveConfig({ plugins: [] }, process.cwd(), local))),
		);
		const explicit =
			options.idleTimeout ??
			(previous?.idleTimeoutExplicit ? previous.idleTimeout : undefined);
		const defaultIdleTimeout = options.editingTemplate
			? DEFAULT_SESSION_IDLE_SECONDS
			: (local.session?.stopIfIdleFor ?? 0) / 1000;
		const record: SessionRecord = {
			name,
			url:
				options.url ??
				(previous && !options.config
					? previous.url
					: (config.url ?? previous?.url)),
			headed: options.headed ?? previous?.headed ?? false,
			idleTimeout: explicit ?? defaultIdleTimeout,
			idleTimeoutExplicit: explicit === undefined ? undefined : true,
			template: previous?.template,
			templateVersion: previous?.templateVersion,
			config,
		};
		if (!restart && previous && (await running(paths))) {
			if (
				record.url !== previous.url ||
				record.headed !== previous.headed ||
				record.idleTimeout !== previous.idleTimeout ||
				record.idleTimeoutExplicit !== previous.idleTimeoutExplicit ||
				record.config.revision !== previous.config.revision
			) {
				throw new CommandError(
					"RESTART_REQUIRED",
					t("session.supervisor.sessionAlreadyRunningPleaseUseRestart", {
						name,
					}),
				);
			}
			return finishStart(
				paths,
				await requireSession(paths, name),
				options.editingTemplate,
			);
		}
		if (!restart) await waitForBrowserShutdown(paths);
		prepareSessionDirectories(paths);
		const newProfile = !previous && !existsSync(paths.profilePath);
		let pendingTemplateDraft: string | undefined;
		if (!previous && options.template) {
			const template = await deriveTemplate(
				options.template,
				paths.profilePath,
			);
			record.template = template.name;
			record.templateVersion = template.version;
			record.url ??= template.url;
			pendingTemplateDraft = template.pendingTemplateDraft;
		}
		const useEntry =
			options.url !== undefined ||
			(previous !== null &&
				options.config !== undefined &&
				record.url !== previous.url);
		const navigate = () =>
			planNavigation(paths.statePath, record.url, useEntry);
		if (restart)
			await restartSession(
				paths,
				record,
				references,
				navigate,
				options.config === undefined ? selectPlugins : undefined,
			);
		else {
			try {
				await launch(paths, record, references, navigate);
			} catch (error) {
				if (newProfile && !(await readSession(paths.sessionPath))) {
					await rm(paths.profilePath, { recursive: true, force: true });
					await rm(paths.statePath, { force: true });
				}
				throw error;
			}
		}
		return {
			...(await finishStart(paths, record, options.editingTemplate)),
			pendingTemplateDraft,
		};
	}
}

export function setSessionPluginEnabled(
	name: string,
	id: string,
	enabled: boolean,
) {
	const paths = sessionPaths(name);
	return withSessionPluginReferences(paths, async (references) => {
		const active = await running(paths);
		if (!active) await waitForBrowserShutdown(paths);
		const previous = await requireSession(paths, name);
		const update = (config: SessionConfig) =>
			enabled
				? references.resolve(() => changePluginState(config, id, true), config)
				: changePluginState(config, id, false);
		const config = await update(previous.config);
		const changed = config !== previous.config;
		if (changed) {
			const record = { ...previous, config };
			if (active) {
				await restartSession(
					paths,
					record,
					references,
					() => planNavigation(paths.statePath, record.url, false),
					update,
				);
			} else {
				if (enabled) await validateConfigPlugins(config);
				await writeRecord(paths.sessionPath, record);
			}
		}
		return {
			id,
			enabled,
			changed,
			state: active ? ("running" as const) : ("stopped" as const),
			restarted: Boolean(active && changed),
		};
	}).finally(() => enabled && collectUnusedPluginPackages());
}

export async function stopSession(name: string) {
	return withStoppedSession(name, async (paths, record, receipt) => ({
		...(await inspect(paths, record)),
		...receipt,
	}));
}

export async function withStoppedSession<T>(
	name: string,
	action: (
		paths: SessionPaths,
		record: SessionRecord,
		receipt: Awaited<ReturnType<typeof stopRunning>>,
	) => Promise<T>,
): Promise<T> {
	const paths = sessionPaths(name);
	await requireSession(paths, name);
	return withSessionLock(paths, async () => {
		const receipt = await stopRunning(paths);
		return action(paths, await requireSession(paths, name), receipt);
	});
}

export async function withProfileProbe<T>(
	profile: string,
	loadConfig: () => Promise<SessionConfig>,
	url: string,
	probe: (session: string) => Promise<T>,
): Promise<T> {
	const name = `verify-${crypto.randomUUID()}`;
	const paths = sessionPaths(name);
	let stopped = false;
	try {
		return await withSessionPluginReferences(paths, async (references) => {
			const record: SessionRecord = {
				name,
				url,
				headed: false,
				idleTimeout: 0,
				profileProbe: true,
				config: await references.resolve(loadConfig),
			};
			try {
				prepareSessionDirectories(paths);
				await copyProfile(profile, paths.profilePath);
				await launch(paths, record, references, () =>
					planNavigation(paths.statePath, url, true),
				);
				return await probe(record.name);
			} finally {
				await stopRunning(paths);
				stopped = true;
				await rm(paths.dir, { recursive: true, force: true });
			}
		});
	} finally {
		if (stopped) await rm(paths.run, { recursive: true, force: true });
		await collectUnusedPluginPackages();
	}
}

async function requireStoppedSession(paths: SessionPaths, name: string) {
	const record = await requireSession(paths, name);
	if (await profileInUse(paths)) {
		throw new CommandError(
			"SESSION_BUSY",
			t("session.supervisor.sessionRunningOrShuttingDownPlease", { name }),
			3,
		);
	}
	return record;
}

function updateStoppedSession<T>(
	name: string,
	update: (paths: SessionPaths, record: SessionRecord) => Promise<T>,
): Promise<T> {
	const paths = sessionPaths(name);
	return withSessionLock(paths, async () =>
		update(paths, await requireStoppedSession(paths, name)),
	);
}

export async function renameSession(name: string, newName: string) {
	const paths = sessionPaths(name);
	const target = sessionPaths(newName);
	const renamed = await withOrderedLocks(
		prepareSessionLock(paths),
		prepareSessionLock(target),
		async () => {
			const record = await requireStoppedSession(paths, name);
			if (name === newName) return inspect(paths, record);
			ensurePrivateDirectory(paths.dir);
			await requireOrdinarySession(name);
			const conflict = new CommandError(
				"SESSION_EXISTS",
				t("session.supervisor.sessionNameAlreadyInUsePlease", { newName }),
			);
			if (paths.dir === target.dir || (await profileInUse(target)))
				throw conflict;
			const next = { ...record, name: newName };
			await withPluginCatalogLock(() =>
				renameRecordDirectory(
					paths.dir,
					target.dir,
					target.sessionPath,
					next,
					conflict,
				),
			);
			return inspect(target, next);
		},
	);
	if (name !== newName && renamed.lastUsedAt) await scheduleRemoval();
	return renamed;
}

async function removeStoppedSession(paths: SessionPaths, name: string) {
	await requireOrdinarySession(name);
	await rm(join(paths.run, "network-extension"), {
		recursive: true,
		force: true,
	});
	await rm(paths.dir, { recursive: true });
}

export async function removeSession(name: string): Promise<void> {
	await updateStoppedSession(name, (paths) =>
		removeStoppedSession(paths, name),
	);
	await collectUnusedPluginPackages();
}

async function expiredSession(paths: SessionPaths, name: string) {
	const record = await requireSession(paths, name);
	const candidate = await removalCandidate(
		paths,
		record,
		(await readLocalConfig()).session?.deleteIfIdleFor,
	);
	if (candidate?.due) return candidate;
}

// The scan is only a hint. Serialize with start, rename and template save.
// A running daemon owns admission until it accepts the conditional stop.
export function removeExpiredSession(name: string) {
	const paths = sessionPaths(name);
	return withSessionLock(
		paths,
		async () => {
			const candidate = await expiredSession(paths, name);
			if (!candidate) return false;
			const { instance, lastUsedAt } = candidate;
			if (instance && !(await stopIfStillIdle(paths, instance.id, lastUsedAt)))
				return false;
			// Automatic removal needs positive evidence that even an unknown
			// or stale Chrome owner has released the profile.
			if (
				existsSync(paths.processPath) ||
				existsSync(paths.tokenPath) ||
				(await readProfileLock(paths.profilePath)) !== undefined ||
				(await profileInUse(paths))
			)
				return false;
			const stopped = await expiredSession(paths, name);
			if (stopped?.instance !== null || stopped.lastUsedAt !== lastUsedAt)
				return false;
			await removeStoppedSession(paths, name);
			return true;
		},
		0,
	);
}

export function runSessionRetention(id: string) {
	return runRetentionWorker(id, () => sweepSessions(removeExpiredSession));
}

export async function discardLoginSession(name: string) {
	const paths = sessionPaths(name);
	await withSessionLock(paths, async () => {
		await stopRunning(paths);
		await rm(paths.dir, { recursive: true, force: true });
	});
	await collectUnusedPluginPackages();
}

async function requireOrdinarySession(name: string) {
	if (await isPendingLoginSession(name))
		throw new CommandError(
			"LOGIN_IN_PROGRESS",
			t("session.supervisor.thisSessionHasLoginDraftPlease"),
		);
}

export async function reseedSession(name: string, templateName: string) {
	const reseeded = await updateStoppedSession(name, async (paths, previous) => {
		await requireOrdinarySession(name);
		const stage = await mkdtemp(join(paths.dir, ".reseed-"));
		const nextProfile = join(stage, "next-profile");
		const undo: (() => Promise<void>)[] = [];
		async function move(from: string, to: string) {
			await rename(from, to);
			undo.push(() => rename(to, from));
		}
		let next: SessionRecord;
		try {
			const template = await deriveTemplate(templateName, nextProfile);
			// Revoke the old profile's expiry before replacing any of its data.
			if (existsSync(paths.usagePath))
				await move(paths.usagePath, join(stage, "previous-usage.json"));
			if (existsSync(paths.profilePath))
				await move(paths.profilePath, join(stage, "previous-profile"));
			if (existsSync(paths.statePath))
				await move(paths.statePath, join(stage, "previous-tabs.json"));
			await move(nextProfile, paths.profilePath);
			next = {
				...previous,
				template: template.name,
				templateVersion: template.version,
			};
			await saveLastUsed(paths.usagePath, new Date().toISOString());
			undo.push(() => rm(paths.usagePath, { force: true }));
			await writeRecord(paths.sessionPath, next);
		} catch (error) {
			for (const restore of undo.reverse()) await restore();
			await rm(stage, { recursive: true, force: true });
			throw error;
		}
		await rm(stage, { recursive: true, force: true });
		return inspect(paths, next);
	});
	await scheduleRemoval();
	return reseeded;
}
