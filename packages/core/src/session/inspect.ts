import { basename } from "node:path";
import { isCommandError } from "@boathook/plugin-sdk";
import { configSummary, launchSettings } from "../config/session.ts";
import { storage } from "../storage/index.ts";
import { readStartingSession, sessionRunIds } from "./admission.ts";
import {
	isSessionId,
	namedId,
	type SessionPaths,
	sessionPaths,
	sessionPathsById,
} from "./paths.ts";
import { requireStoredSession, sessionActivity } from "./request.ts";
import {
	readStoredSession,
	type SessionState,
	sessionDirectories,
} from "./store.ts";
import { activeTabUrl, parseTabSnapshot } from "./tab-state.ts";
import { isIdle } from "./usage.ts";

export async function inspect(
	paths: SessionPaths,
	saved: SessionState,
	{ allowUnknown = false, includeActiveCommand = false, starting = false } = {},
) {
	const activity = await sessionActivity(paths, saved.lastUsedAt).catch(
		(error: unknown) => {
			if (
				(allowUnknown || starting) &&
				isCommandError(error) &&
				error.code === "SESSION_BUSY"
			)
				return undefined;
			throw error;
		},
	);
	const active = activity?.instance;
	let state: "running" | "starting" | "stopped" | "unknown" = "stopped";
	if (active) state = "running";
	else if (starting) state = "starting";
	else if (!activity) state = "unknown";
	const { config, ...session } = saved.record;
	return {
		...session,
		...launchSettings(config),
		lastUsedAt: state === "starting" ? null : (activity?.lastUsedAt ?? null),
		activeUrl: activeTabUrl(parseTabSnapshot(saved.tabs)),
		config: {
			path: storage().session(paths.dir).location,
			...configSummary(config),
		},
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

function startingStatus(name: string) {
	return { name, state: "starting", lastUsedAt: null } as const;
}

async function inspectDirectory(id: string, includeActiveCommand: boolean) {
	let name: string | undefined;
	try {
		const paths = sessionPathsById(id);
		// A reservation can become a published record while the inventory is read.
		const startup = await readStartingSession(paths);
		if (startup && namedId(startup.name) !== id) throw new Error();
		name = startup?.name;
		const saved = readStoredSession(paths.dir, !!startup);
		if (!saved) return name ? startingStatus(name) : null;
		name = saved.record.name;
		return await inspect(paths, saved, {
			allowUnknown: true,
			includeActiveCommand,
			starting: !!startup,
		});
	} catch (error) {
		// Never expose parser errors or invent a usable session name for a damaged directory.
		return {
			name: name ?? `@${id}`,
			state: "unknown",
			lastUsedAt: null,
			issue:
				isCommandError(error) &&
				(error.code === "STORAGE_BUSY" || error.code === "SESSION_BUSY")
					? error.code
					: "SESSION_RECORD_UNREADABLE",
		} as const;
	}
}

export async function listSessions(onlyRunning: boolean, idleMs?: number) {
	const cutoff = idleMs === undefined ? undefined : Date.now() - idleMs;
	const ids = new Set(await sessionRunIds());
	for (const directory of await sessionDirectories()) {
		const id = basename(directory);
		if (isSessionId(id)) ids.add(id);
	}
	const sessions = await Promise.all(
		Array.from(ids, (id) => inspectDirectory(id, cutoff !== undefined)),
	);
	return sessions
		.filter((s) => s !== null)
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
		const saved = readStoredSession(paths.dir, true);
		if (saved?.record.name !== name) return startingStatus(name);
		return inspect(paths, saved, { includeActiveCommand: true, starting });
	}
	return inspect(paths, requireStoredSession(paths, name), {
		includeActiveCommand: true,
	});
}
