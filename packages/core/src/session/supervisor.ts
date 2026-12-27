import { randomUUID } from "node:crypto";
import { closeSync, existsSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { getLanguage, t } from "@boathook/i18n";
import { CommandError, isCommandError } from "@boathook/plugin-sdk";
import { copyProfile } from "../browser/profile.ts";
import { readIdleDeletionMs, readLocalConfig } from "../config/local.ts";
import {
	changePluginState,
	resolveStartConfig,
	type SessionConfig,
	type StartOptions,
	templateConfig,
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
import { sessionStore } from "../storage/index.ts";
import {
	occupiesSessionSlot,
	readStartingInstance,
	type TrackSessionLaunch,
	withSessionSlot,
} from "./admission.ts";
import { inspect } from "./inspect.ts";
import { withOrderedLocks, withPathLock } from "./lock.ts";
import {
	openProcessLog,
	rotateProcessLog,
	useProcessLogStreams,
} from "./log.ts";
import { requireLogin } from "./login-check.ts";
import { type LaunchPlan, planNavigation } from "./navigation.ts";
import {
	prepareSessionDirectories,
	prepareSessionLock,
	reseedStage,
	type SessionPaths,
	sessionPaths,
} from "./paths.ts";
import {
	type PendingPluginReferences,
	withPendingPluginReferences,
} from "./plugin-references.ts";
import {
	clearAbandonedInstance,
	clearAbandonedSocket,
	stopIfStillIdle,
	stopRunning,
	waitForBrowserShutdown,
} from "./recovery.ts";
import { requireSession, requireStoredSession, running } from "./request.ts";
import {
	type Nomination,
	removalCandidate,
	sweepSessions,
} from "./retention.ts";
import { runRetentionWorker, scheduleRemoval } from "./retention-worker.ts";
import {
	browserStartTimeoutMs,
	daemonPrepareTimeoutMs,
	type StartupResult,
	startupCleanupTimeoutMs,
} from "./startup.ts";
import {
	readStoredSession,
	renameRecordDirectory,
	type SessionRecord,
	type SessionState,
} from "./store.ts";
import { parseTabSnapshot } from "./tab-state.ts";
import { deriveTemplate, isPendingLoginSession } from "./templates.ts";

export const startLockWaitMs =
	daemonPrepareTimeoutMs + browserStartTimeoutMs + startupCleanupTimeoutMs;

async function withSessionLock<T>(
	paths: SessionPaths,
	run: () => Promise<T>,
	waitMs?: number,
) {
	function runWithPrivateDirectory() {
		if (existsSync(paths.dir)) ensurePrivateDirectory(paths.dir);
		if (existsSync(paths.run)) ensurePrivateDirectory(paths.run);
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
	return inspect(paths, requireStoredSession(paths, record.name));
}

function launchPlan(
	saved: SessionState | null,
	entry: string | undefined,
	useEntry: boolean,
): LaunchPlan {
	return {
		previous: saved && {
			revision: saved.revision,
			lastUsedAt: saved.lastUsedAt,
		},
		navigation: planNavigation(
			saved && parseTabSnapshot(saved.tabs),
			entry,
			useEntry,
		),
	};
}

async function launch(
	paths: SessionPaths,
	record: SessionRecord,
	references: PendingPluginReferences,
	trackLaunch: TrackSessionLaunch,
	navigation: () => LaunchPlan | Promise<LaunchPlan>,
	onFailureRevision?: (revision: string) => void,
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
	const log = openProcessLog(paths.logPath);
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
				stdin: new TextEncoder().encode(
					JSON.stringify({ id, record, language: getLanguage() }),
				),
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
		if (!result.ok) {
			if (result.revision) onFailureRevision?.(result.revision);
			throw new CommandError(result.code, result.error, result.exitCode);
		}
	}
	try {
		await references.trackLaunch({ id, pid: child.pid });
		await waitFor(prepared.promise, daemonPrepareTimeoutMs);
		const plan = await navigation();
		await clearAbandonedSocket(paths.socketPath);
		// Record the child before it can take ownership of the profile.
		await trackLaunch({ id, pid: child.pid, socketPath: paths.socketPath });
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
	trackLaunch: TrackSessionLaunch,
	navigate: (saved: SessionState) => LaunchPlan,
	refreshConfig?: (saved: SessionConfig) => Promise<SessionConfig>,
): Promise<void> {
	const retry = Symbol("session config updated while restarting");
	let previous: SessionState | undefined;
	let stoppedState: SessionState;

	async function stopAndPlan(): Promise<LaunchPlan> {
		const stopped = await stopRunning(paths);
		// A live daemon may have saved a plugin change or a newer tab snapshot
		// while its replacement was preparing. Read them together after stop.
		stoppedState = requireStoredSession(paths, record.name);
		if (stopped) previous = stoppedState;
		if (refreshConfig) {
			const config = await refreshConfig(stoppedState.record.config);
			if (config.revision !== record.config.revision) {
				record.config = config;
				throw retry;
			}
		}
		return navigate(stoppedState);
	}

	// Rollback can only take over the revision held by this failed launch.
	// If a child vanished before reporting it, a changed revision blocks recovery.
	function onFailureRevision(revision: string) {
		if (previous) previous = { ...previous, revision };
	}
	try {
		await launch(
			paths,
			record,
			references,
			trackLaunch,
			stopAndPlan,
			onFailureRevision,
		).catch((error: unknown) => {
			if (error !== retry) throw error;
			return launch(
				paths,
				record,
				references,
				trackLaunch,
				() => navigate(stoppedState),
				onFailureRevision,
			);
		});
	} catch (error) {
		if (!previous) throw error;
		const original = previous;
		const recoveryMessage = await launch(
			paths,
			original.record,
			references,
			trackLaunch,
			() =>
				launchPlan(original, original.record.config.session?.startUrl, false),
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
		if (options.config || options.pluginIds?.length || local.plugins?.length)
			await collectUnusedPluginPackages();
	}

	async function startLocked(references: PendingPluginReferences) {
		// A closing daemon can save tabs and usage without advancing its
		// revision. Observe the stopped aggregate only after profile release.
		const active = !restart && (await running(paths));
		if (!restart && !active) await waitForBrowserShutdown(paths);
		const saved =
			restart || active
				? requireStoredSession(paths, name)
				: readStoredSession(paths.dir);
		const previous = saved?.record ?? null;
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
		const prepare = (saved?: SessionConfig) =>
			references.resolve(async () => {
				let selected = await resolveStartConfig(local, options, saved);
				for (const id of options.pluginIds ?? [])
					selected = await changePluginState(selected, id, true);
				return selected;
			}, saved);
		const config = await prepare(previous?.config);
		const record: SessionRecord = {
			name,
			template: previous?.template,
			templateVersion: previous?.templateVersion,
			config,
		};
		if (previous && active) {
			if (record.config.revision !== previous.config.revision) {
				throw new CommandError(
					"RESTART_REQUIRED",
					t("session.supervisor.sessionAlreadyRunningPleaseUseRestart", {
						name,
					}),
				);
			}
			return finishStart(paths, previous, options.editingTemplate);
		}
		let pendingTemplateDraft: string | undefined;
		let cleanupNewProfile = false;
		try {
			await withSessionSlot(paths, name, restart, startInstance);
		} catch (error) {
			if (
				!saved &&
				existsSync(paths.run) &&
				!sessionStore(paths.dir).read() &&
				!(await occupiesSessionSlot(paths).catch(() => true))
			) {
				if (cleanupNewProfile)
					await rm(paths.profilePath, { recursive: true, force: true });
				await removeRuntime(paths);
			}
			throw error;
		}
		return {
			...(await finishStart(paths, record, options.editingTemplate)),
			pendingTemplateDraft,
		};

		async function startInstance(trackLaunch: TrackSessionLaunch) {
			prepareSessionDirectories(paths);
			const newProfile = !previous && !existsSync(paths.profilePath);
			if (!previous && options.template) {
				const template = await deriveTemplate(
					options.template,
					paths.profilePath,
				);
				record.template = template.name;
				record.templateVersion = template.version;
				if (!config.session?.startUrl && template.url)
					record.config = templateConfig(config, template.url);
				pendingTemplateDraft = template.pendingTemplateDraft;
			}
			const entry = record.config.session?.startUrl;
			const useEntry =
				options.url !== undefined ||
				(previous !== null &&
					options.config !== undefined &&
					entry !== undefined &&
					entry !== previous.config.session?.startUrl);
			const navigate = (state: SessionState | null) =>
				launchPlan(state, record.config.session?.startUrl, useEntry);
			if (restart) {
				await restartSession(
					paths,
					record,
					references,
					trackLaunch,
					navigate,
					options.config === undefined
						? async (saved) =>
								saved.revision === previous?.config.revision
									? config
									: prepare(saved)
						: undefined,
				);
				return;
			}
			cleanupNewProfile = newProfile;
			const plan = navigate(saved);
			await launch(paths, record, references, trackLaunch, () => plan);
		}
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
		const saved = requireStoredSession(paths, name);
		const previous = saved.record;
		const update = (config: SessionConfig) =>
			references.resolve(async () => {
				const next = await changePluginState(config, id, enabled);
				if (!active || next === config) return next;
				return resolveStartConfig(await readLocalConfig(), {}, next);
			}, config);
		const config = await update(previous.config);
		const changed = config !== previous.config;
		if (changed) {
			const record = { ...previous, config };
			if (active) {
				await withSessionSlot(paths, name, true, (trackLaunch) =>
					restartSession(
						paths,
						record,
						references,
						trackLaunch,
						(state) =>
							launchPlan(state, record.config.session?.startUrl, false),
						update,
					),
				);
			} else {
				if (enabled) await validateConfigPlugins(config);
				sessionStore(paths.dir).replace(saved.revision, record);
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
	const paths = sessionPaths(name);
	return withSessionLock(paths, async () => {
		const starting = await readStartingInstance(paths);
		const stopped = { name, state: "stopped" as const, lastUsedAt: null };
		try {
			const saved = starting
				? readStoredSession(paths.dir, true)
				: requireStoredSession(paths, name);
			if (saved) parseTabSnapshot(saved.tabs);
		} catch (error) {
			if (!isCommandError(error)) throw error;
			const missing =
				error.code === "SESSION_NOT_FOUND" && existsSync(paths.processPath);
			if (
				!missing &&
				error.code !== "STORAGE_UNAVAILABLE" &&
				error.code !== "SESSION_RECORD_UNREADABLE"
			)
				throw error;
			const receipt = await stopRunning(paths, "unreadable");
			if (!receipt) throw error;
			return { ...stopped, ...receipt, issue: error.code };
		}
		const receipt = await stopRunning(paths);
		const saved = readStoredSession(paths.dir, !!starting);
		return { ...(saved ? await inspect(paths, saved) : stopped), ...receipt };
	});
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
	requireSession(paths, name);
	return withSessionLock(paths, async () => {
		const receipt = await stopRunning(paths);
		return action(paths, requireSession(paths, name), receipt);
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
	try {
		return await withSessionPluginReferences(paths, async (references) => {
			const record: SessionRecord = {
				name,
				profileProbe: true,
				config: templateConfig(await references.resolve(loadConfig), url, true),
			};
			try {
				await withSessionSlot(paths, name, false, async (trackLaunch) => {
					prepareSessionDirectories(paths);
					await copyProfile(profile, paths.profilePath);
					await launch(paths, record, references, trackLaunch, () =>
						launchPlan(null, url, true),
					);
				});
				return await probe(record.name);
			} finally {
				await stopRunning(paths);
				if (!(await occupiesSessionSlot(paths).catch(() => true))) {
					const store = sessionStore(paths.dir);
					const saved = store.read();
					if (saved) store.remove(saved.revision);

					await removeRuntime(paths);
					await rm(paths.dir, { recursive: true, force: true });
				}
			}
		});
	} finally {
		await collectUnusedPluginPackages();
	}
}

// Only under the name lock after verifying the session has released its slot.
// The lock itself lives outside both directories and is never unlinked.
function removeRuntime(paths: SessionPaths) {
	return rm(paths.run, { recursive: true, force: true });
}

async function requireStoppedSession(paths: SessionPaths, name: string) {
	const saved = requireStoredSession(paths, name);
	if (await occupiesSessionSlot(paths)) {
		throw new CommandError(
			"SESSION_BUSY",
			t("session.supervisor.sessionRunningOrShuttingDownPlease", { name }),
			3,
		);
	}
	return saved;
}

function updateStoppedSession<T>(
	name: string,
	update: (paths: SessionPaths, saved: SessionState) => Promise<T>,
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
			const saved = await requireStoppedSession(paths, name);
			if (name === newName) return inspect(paths, saved);
			parseTabSnapshot(saved.tabs);
			ensurePrivateDirectory(paths.dir);
			await requireOrdinarySession(name);
			const conflict = new CommandError(
				"SESSION_EXISTS",
				t("session.supervisor.sessionNameAlreadyInUsePlease", { newName }),
			);
			if (paths.dir === target.dir || (await occupiesSessionSlot(target)))
				throw conflict;
			await removeRuntime(paths);
			const next = { ...saved.record, name: newName };
			const revision = await withPluginCatalogLock(() =>
				renameRecordDirectory(
					paths.dir,
					target.dir,
					() =>
						sessionStore(paths.dir).rename(
							saved.revision,
							basename(target.dir),
							newName,
						),
					conflict,
				),
			);
			return inspect(target, { ...saved, record: next, revision });
		},
	);
	if (name !== newName) await scheduleRemoval();
	return renamed;
}

async function removeStoppedSession(paths: SessionPaths, name: string) {
	await requireOrdinarySession(name);
	const saved = requireStoredSession(paths, name);
	await removeRuntime(paths);
	sessionStore(paths.dir).remove(saved.revision);

	await rm(paths.dir, { recursive: true });
}

export async function removeSession(name: string): Promise<void> {
	await updateStoppedSession(name, (paths) =>
		removeStoppedSession(paths, name),
	);
	await collectUnusedPluginPackages();
}

async function expiredSession(paths: SessionPaths, name: string) {
	const saved = requireStoredSession(paths, name);
	const candidate = await removalCandidate(
		paths,
		saved,
		await readIdleDeletionMs(),
	);
	if (candidate?.due) return candidate;
}

// The scan is only a hint. Serialize with start, rename and template save.
// A running daemon owns admission until it accepts the conditional stop.
export function removeExpiredSession(name: string, expected?: Nomination) {
	const paths = sessionPaths(name);
	return withSessionLock(
		paths,
		async () => {
			const candidate = await expiredSession(paths, name);
			if (!candidate) return false;
			const { revision, instanceId, lastUsedAt } = candidate;
			if (
				expected &&
				(expected.revision !== revision ||
					expected.instanceId !== instanceId ||
					expected.lastUsedAt !== lastUsedAt)
			)
				return false;
			if (
				instanceId &&
				(!lastUsedAt || !(await stopIfStillIdle(paths, instanceId, lastUsedAt)))
			)
				return false;
			if (!(await clearAbandonedInstance(paths, name))) return false;
			const stopped = await expiredSession(paths, name);
			if (
				stopped?.revision !== revision ||
				stopped.instanceId !== undefined ||
				stopped.lastUsedAt !== lastUsedAt
			)
				return false;
			if (!lastUsedAt) {
				// First verified absence starts a full interval, even for an old profile.
				sessionStore(paths.dir).saveUsage(revision, new Date().toISOString());
				return false;
			}
			await removeStoppedSession(paths, name);
			return true;
		},
		0,
	);
}

export function runSessionRetention(id: string) {
	useProcessLogStreams([2]);
	return runRetentionWorker(id, async (log) => {
		const finish = await rotateProcessLog(log, [2]);
		try {
			return await sweepSessions(removeExpiredSession);
		} finally {
			await finish();
		}
	});
}

export async function discardLoginSession(name: string) {
	const paths = sessionPaths(name);
	await withSessionLock(paths, async () => {
		await stopRunning(paths);
		const store = sessionStore(paths.dir);
		const saved = store.read();
		if (saved) store.remove(saved.revision);

		await removeRuntime(paths);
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
		const stage = reseedStage(paths.dir);
		await mkdir(stage, { mode: 0o700 });
		const nextProfile = join(stage, "next-profile");
		const undo: (() => Promise<void>)[] = [];
		async function move(from: string, to: string) {
			await rename(from, to);
			undo.push(() => rename(to, from));
		}
		const store = sessionStore(paths.dir);
		let claimed: string | undefined;
		let saved: SessionState;
		try {
			const template = await deriveTemplate(templateName, nextProfile);
			// Revoke the old profile's expiry before replacing any of its data.
			claimed = store.claim(previous.revision);
			if (existsSync(paths.profilePath))
				await move(paths.profilePath, join(stage, "previous-profile"));
			await move(nextProfile, paths.profilePath);
			const record = {
				...previous.record,
				template: template.name,
				templateVersion: template.version,
			};
			const lastUsedAt = new Date().toISOString();
			const revision = store.reset(claimed, record, lastUsedAt);
			saved = { revision, record, tabs: null, lastUsedAt };
		} catch (error) {
			// Keep the stage intact if a move cannot be reversed. Never discard
			// the previous profile until it is back in place or reset has committed.
			for (const restore of undo.reverse()) await restore();
			await rm(stage, { recursive: true, force: true });
			if (claimed && previous.lastUsedAt)
				store.saveUsage(claimed, previous.lastUsedAt);
			throw error;
		}
		await rm(stage, { recursive: true, force: true });
		return inspect(paths, saved);
	});
	await scheduleRemoval();
	return reseeded;
}
