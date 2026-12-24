import { randomUUID } from "node:crypto";
import { closeSync, existsSync } from "node:fs";
import { mkdtemp, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { getLanguage, t } from "@boathook/i18n";
import { CommandError, isCommandError } from "@boathook/plugin-sdk";
import { copyProfile } from "../browser/profile.ts";
import { readIdleDeletionMs, readLocalConfig } from "../config/local.ts";
import {
	changePluginState,
	configSummary,
	launchSettings,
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
import {
	listStartingSessions,
	occupiesSessionSlot,
	readStartingInstance,
	readStartingSession,
	type TrackSessionLaunch,
	withSessionSlot,
} from "./admission.ts";
import { withOrderedLocks, withPathLock } from "./lock.ts";
import {
	openProcessLog,
	rotateProcessLog,
	useProcessLogStreams,
} from "./log.ts";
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
import {
	clearAbandonedInstance,
	clearAbandonedSocket,
	stopIfStillIdle,
	stopRunning,
	waitForBrowserShutdown,
} from "./recovery.ts";
import { requireSession, running, sessionActivity } from "./request.ts";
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
	listSessionRecords,
	readSession,
	renameRecordDirectory,
	type SessionRecord,
	writeRecord,
} from "./store.ts";
import { readActiveTabUrl } from "./tab-state.ts";
import { deriveTemplate, isPendingLoginSession } from "./templates.ts";
import { isIdle, saveLastUsed } from "./usage.ts";

export const startLockWaitMs =
	daemonPrepareTimeoutMs + browserStartTimeoutMs + startupCleanupTimeoutMs;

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
	{ allowUnknown = false, includeActiveCommand = false, starting = false } = {},
) {
	const activity = await sessionActivity(paths).catch((error: unknown) => {
		if (
			(allowUnknown || starting) &&
			isCommandError(error) &&
			error.code === "SESSION_BUSY"
		)
			return undefined;
		throw error;
	});
	const active = activity?.instance;
	let state: "running" | "starting" | "stopped" | "unknown" = "stopped";
	if (active) state = "running";
	else if (starting) state = "starting";
	else if (!activity) state = "unknown";
	const { config, ...session } = record;
	return {
		...session,
		...launchSettings(config),
		lastUsedAt: state === "starting" ? null : (activity?.lastUsedAt ?? null),
		activeUrl: readActiveTabUrl(paths.statePath),
		config: { path: paths.sessionPath, ...configSummary(config) },
		state,
		pid: active?.pid,
		...(active?.restartRequired && { restartRequired: true }),
		...(includeActiveCommand &&
			active && {
				activeCommand: active.activeCommand,
				running: active.running,
				queued: active.queued,
				configurationUpdate: active.configurationUpdate,
			}),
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

function startingStatus(name: string) {
	return { name, state: "starting", lastUsedAt: null } as const;
}

export async function listSessions(onlyRunning: boolean, idleMs?: number) {
	const cutoff = idleMs === undefined ? undefined : Date.now() - idleMs;
	// Read reservations first. A published session may lose its reservation during this query.
	const startups = onlyRunning ? [] : await listStartingSessions();
	const starting = new Set(startups.map((startup) => startup.name));
	const records = await listSessionRecords();
	const sessions = await Promise.all(
		records.map((record) =>
			inspect(sessionPaths(record.name), record, {
				allowUnknown: true,
				includeActiveCommand: cutoff !== undefined,
				starting: starting.delete(record.name),
			}),
		),
	);
	return [...sessions, ...Array.from(starting, startingStatus)]
		.filter(
			(s) =>
				(!onlyRunning || s.state === "running") &&
				(cutoff === undefined || isIdle(s, cutoff)),
		)
		.sort((a, b) => a.name.localeCompare(b.name));
}

export async function sessionStatus(name: string) {
	const paths = sessionPaths(name);
	const starting = (await readStartingSession(paths))?.name === name;
	if (starting) {
		const record = await readSession(paths.sessionPath);
		if (record?.name !== name) return startingStatus(name);
		return inspect(paths, record, { includeActiveCommand: true, starting });
	}
	return inspect(paths, await requireSession(paths, name), {
		includeActiveCommand: true,
	});
}

async function launch(
	paths: SessionPaths,
	record: SessionRecord,
	references: PendingPluginReferences,
	trackLaunch: TrackSessionLaunch,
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
		if (!result.ok)
			throw new CommandError(result.code, result.error, result.exitCode);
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
				navigation: planNavigation(
					paths.statePath,
					saved.config.session?.startUrl,
					false,
				),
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
		await launch(paths, record, references, trackLaunch, stopAndPlan).catch(
			(error: unknown) => {
				if (error !== retry) throw error;
				return launch(paths, record, references, trackLaunch, navigate);
			},
		);
	} catch (error) {
		if (!previous) throw error;
		const { record: saved, navigation } = previous;
		const recoveryMessage = await launch(
			paths,
			saved,
			references,
			trackLaunch,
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
		if (options.config || options.pluginIds?.length || local.plugins?.length)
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
		if (!restart && previous && (await running(paths))) {
			if (record.config.revision !== previous.config.revision) {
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
		let pendingTemplateDraft: string | undefined;
		let cleanupNewProfile = false;
		try {
			await withSessionSlot(paths, name, restart, startInstance);
		} catch (error) {
			if (
				!(await readSession(paths.sessionPath)) &&
				!(await occupiesSessionSlot(paths).catch(() => true))
			) {
				if (cleanupNewProfile) {
					await rm(paths.profilePath, { recursive: true, force: true });
					await rm(paths.statePath, { force: true });
				}
				await rm(paths.run, { recursive: true, force: true });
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
			const navigate = () => planNavigation(paths.statePath, entry, useEntry);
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
			await launch(paths, record, references, trackLaunch, navigate);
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
		const previous = await requireSession(paths, name);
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
						() =>
							planNavigation(
								paths.statePath,
								record.config.session?.startUrl,
								false,
							),
						update,
					),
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
	const paths = sessionPaths(name);
	return withSessionLock(paths, async () => {
		if (!(await readStartingInstance(paths))) await requireSession(paths, name);
		const receipt = await stopRunning(paths);
		const record = await readSession(paths.sessionPath);
		const status = record
			? await inspect(paths, record)
			: { name, state: "stopped" as const, lastUsedAt: null };
		return { ...status, ...receipt };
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
						planNavigation(paths.statePath, url, true),
					);
				});
				return await probe(record.name);
			} finally {
				await stopRunning(paths);
				if (!(await occupiesSessionSlot(paths).catch(() => true))) {
					await rm(paths.run, { recursive: true, force: true });
					await rm(paths.dir, { recursive: true, force: true });
				}
			}
		});
	} finally {
		await collectUnusedPluginPackages();
	}
}

async function requireStoppedSession(paths: SessionPaths, name: string) {
	const record = await requireSession(paths, name);
	if (await occupiesSessionSlot(paths)) {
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
			if (paths.dir === target.dir || (await occupiesSessionSlot(target)))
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
	if (name !== newName) await scheduleRemoval();
	return renamed;
}

async function removeStoppedSession(paths: SessionPaths, name: string) {
	await requireOrdinarySession(name);
	await rm(paths.run, { recursive: true, force: true });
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
				await saveLastUsed(paths.usagePath, new Date().toISOString());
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
		await rm(paths.run, { recursive: true, force: true });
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
