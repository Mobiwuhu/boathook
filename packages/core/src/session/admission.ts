import { rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import { z } from "zod";
import { profileBrowserProcess } from "../browser/close.ts";
import { readConcurrentSessionLimit } from "../config/local.ts";
import { socketListening } from "../ipc/client.ts";
import { instanceArgument } from "../runtime/process-identity.ts";
import type { Endpoint, SessionSnapshot } from "../storage/contract.ts";
import { sessionStore } from "../storage/index.ts";
import { lockDirectory } from "../storage/paths.ts";
import { isPathLocked, withPathLock } from "./lock.ts";
import { profileNameSchema } from "./name.ts";
import { isSessionId, type SessionPaths, sessionPathsById } from "./paths.ts";
import { isProcessAlive, isSessionDaemonProcess } from "./process.ts";
import { readSessionProcess } from "./request.ts";
import {
	type ProcessRecord,
	processSchema,
	readOwner,
	sessionDirectories,
	writeRecord,
} from "./store.ts";

const startupSchema = z.object({
	name: profileNameSchema,
	ownerPid: z.int().positive().optional(),
	instance: processSchema.optional(),
});

type StartupReservation = z.infer<typeof startupSchema>;
export type TrackSessionLaunch = (instance: ProcessRecord) => Promise<void>;

export async function readStartup(
	paths: SessionPaths,
	value = sessionStore(paths.dir).reservation(),
) {
	return value === null ? null : startupSchema.parse(value);
}

export async function readStartingInstance(paths: SessionPaths) {
	return (await readStartup(paths))?.instance;
}

export function clearStartingInstance(paths: SessionPaths) {
	return sessionStore(paths.dir).clearReservation();
}

function liveLaunch(instance: ProcessRecord | undefined) {
	return (
		instance &&
		isSessionDaemonProcess(
			instance.pid,
			instanceArgument(instance.socketPath, instance.id),
		)
	);
}

async function hasInstanceOwner(
	paths: SessionPaths,
	startup: StartupReservation | null,
	endpoint?: Endpoint | null,
) {
	const owner = startup?.ownerPid;
	if (owner && isProcessAlive(owner) && (await isPathLocked(paths.lockPath)))
		return true;
	if (liveLaunch(startup?.instance)) return true;
	return profileInUse(paths, endpoint);
}

export async function profileInUse(
	paths: SessionPaths,
	endpoint?: Endpoint | null,
): Promise<boolean> {
	if (await socketListening(paths.socketPath)) return true;
	await readSessionProcess(paths, endpoint);
	return Boolean(await profileBrowserProcess(paths.profilePath));
}

export async function occupiesSessionSlot(paths: SessionPaths) {
	return hasInstanceOwner(paths, await readStartup(paths));
}

export async function readStartingSession(
	paths: SessionPaths,
	snapshot?: SessionSnapshot,
) {
	const startup = await readStartup(paths, snapshot?.reservation);
	if (!startup) return null;
	const occupied = await hasInstanceOwner(
		paths,
		startup,
		snapshot?.endpoint,
	).catch(() => true);
	return occupied ? startup : null;
}

// Include pending launches from SQLite and unpublished profiles on disk.
export async function sessionIds(keys?: Iterable<string>) {
	return (await sessionDirectories(keys))
		.map((dir) => basename(dir))
		.filter(isSessionId);
}

async function slotInUse(id: string) {
	try {
		return await occupiesSessionSlot(sessionPathsById(id));
	} catch {
		// Keep uncertain owners in the count until they can be identified.
		return true;
	}
}

async function checkCapacity(paths: SessionPaths, limit: number) {
	const ownId = basename(paths.dir);
	const ids = (await sessionIds()).filter((id) => id !== ownId);
	const batchSize = 16;
	let occupied = 0;
	for (let i = 0; i < ids.length; i += batchSize) {
		const inUse = await Promise.all(ids.slice(i, i + batchSize).map(slotInUse));
		occupied += inUse.filter(Boolean).length;
		if (occupied >= limit)
			throw new CommandError(
				"SESSION_LIMIT_REACHED",
				t("session.limits.instancesReached", { limit }),
				3,
			);
	}
}

function startupBusy() {
	return new CommandError(
		"SESSION_BUSY",
		t("session.request.temporarilyCouldNotConfirmSessionInstance"),
		3,
	);
}

// The caller already holds the per-session lock. The shared lock serializes
// admission across names, then Chrome may start in parallel in each session.
export async function withSessionSlot<T>(
	paths: SessionPaths,
	name: string,
	replacing: boolean,
	run: (trackLaunch: TrackSessionLaunch) => Promise<T>,
): Promise<T> {
	const store = sessionStore(paths.dir);
	const ownerPid = process.pid;
	await withPathLock(
		join(lockDirectory(), "session-admission.lock"),
		async () => {
			const previous = await readStartingInstance(paths);
			if (
				previous &&
				liveLaunch(previous) &&
				store.endpoint()?.id !== previous.id
			)
				throw startupBusy();
			const limit = await readConcurrentSessionLimit();
			if (
				typeof limit === "number" &&
				!(replacing && (await profileInUse(paths)))
			)
				await checkCapacity(paths, limit);
			store.reserve({ name, ownerPid });
		},
	);
	let instance: ProcessRecord | undefined;
	let published = false;
	try {
		const result = await run(async (launch) => {
			if (liveLaunch(instance)) throw startupBusy();
			store.reserve({ name, ownerPid, instance: launch });
			await writeRecord(paths.ownerPath, { id: launch.id, pid: launch.pid });
			instance = launch;
		});
		published = instance !== undefined;
		return result;
	} finally {
		// A published daemon consumed its reservation atomically. Leave an unpublished
		// survivor visible to stop; never remove another instance's emergency identity.
		if (!published && store.reservation()) {
			if (
				instance &&
				(liveLaunch(instance) || (await profileInUse(paths).catch(() => true)))
			)
				store.reserve({ name, instance });
			else {
				if (instance && (await readOwner(paths))?.id === instance.id)
					await rm(paths.ownerPath, { force: true });
				store.clearReservation();
			}
		}
	}
}
