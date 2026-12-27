import { rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import { z } from "zod";
import { profileBrowserProcess } from "../browser/close.ts";
import { readConcurrentSessionLimit } from "../config/local.ts";
import { socketListening } from "../ipc/client.ts";
import { instanceArgument } from "../runtime/process-identity.ts";
import { ensurePrivateDirectory } from "../storage/files.ts";
import { stateRoot } from "../storage/paths.ts";
import { isPathLocked, withPathLock } from "./lock.ts";
import { profileNameSchema } from "./name.ts";
import { isSessionId, type SessionPaths, sessionPathsById } from "./paths.ts";
import { isProcessAlive, isSessionDaemonProcess } from "./process.ts";
import { readSessionProcess } from "./request.ts";
import {
	listDirectories,
	type ProcessRecord,
	processSchema,
	readJson,
	readProcess,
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

export function startupPath(paths: SessionPaths) {
	return join(paths.run, "starting.json");
}

export function readStartup(paths: SessionPaths) {
	return readJson(startupPath(paths), startupSchema);
}

export async function readStartingInstance(paths: SessionPaths) {
	return (await readStartup(paths))?.instance;
}

export function clearStartingInstance(paths: SessionPaths) {
	return rm(startupPath(paths), { force: true });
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
) {
	const owner = startup?.ownerPid;
	if (owner && isProcessAlive(owner) && (await isPathLocked(paths.lockPath)))
		return true;
	if (liveLaunch(startup?.instance)) return true;
	return profileInUse(paths);
}

export async function profileInUse(paths: SessionPaths): Promise<boolean> {
	if (await socketListening(paths.socketPath)) return true;
	await readSessionProcess(paths);
	return Boolean(await profileBrowserProcess(paths.profilePath));
}

export async function occupiesSessionSlot(paths: SessionPaths) {
	return hasInstanceOwner(paths, await readStartup(paths));
}

export async function readStartingSession(paths: SessionPaths) {
	const startup = await readStartup(paths);
	if (!startup) return null;
	const occupied = await hasInstanceOwner(paths, startup).catch(() => true);
	return occupied ? startup : null;
}

// A reservation may precede its profile and database row. Conversely, a
// missing runtime directory does not prove that Chrome released the profile.
export async function sessionIds() {
	const directories = await sessionDirectories();
	const runtime = await listDirectories(join(stateRoot(), "run"));
	const ids = new Set<string>();
	for (const directory of [...directories, ...runtime]) {
		const id = basename(directory);
		if (isSessionId(id)) ids.add(id);
	}
	return [...ids];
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
	const ownId = basename(paths.run);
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
	const pending = startupPath(paths);
	const ownerPid = process.pid;
	await withPathLock(
		join(paths.root, "run", "session-admission.lock"),
		async () => {
			const previous = await readStartingInstance(paths);
			if (
				previous &&
				liveLaunch(previous) &&
				(await readProcess(paths.processPath))?.id !== previous.id
			)
				throw startupBusy();
			const limit = await readConcurrentSessionLimit();
			if (
				typeof limit === "number" &&
				!(replacing && (await profileInUse(paths)))
			)
				await checkCapacity(paths, limit);
			ensurePrivateDirectory(paths.run);
			await writeRecord(pending, { name, ownerPid });
		},
	);
	let instance: ProcessRecord | undefined;
	try {
		return await run(async (launch) => {
			if (liveLaunch(instance)) throw startupBusy();
			await writeRecord(pending, { name, ownerPid, instance: launch });
			instance = launch;
		});
	} finally {
		// Keep the marker for stop if an unpublished daemon or Chrome survived.
		if (
			instance &&
			(await readProcess(paths.processPath))?.id !== instance.id &&
			(liveLaunch(instance) || (await profileInUse(paths).catch(() => true)))
		)
			await writeRecord(pending, { name, instance });
		else await clearStartingInstance(paths);
	}
}
