import { rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import { z } from "incur";
import { readSessionInstanceLimit } from "../config/local.ts";
import { instanceArgument } from "../runtime/process-identity.ts";
import { ensurePrivateDirectory } from "../storage/files.ts";
import { isPathLocked, withPathLock } from "./lock.ts";
import { type SessionPaths, sessionPathsById } from "./paths.ts";
import { isProcessAlive, isSessionDaemonProcess } from "./process.ts";
import { profileInUse } from "./request.ts";
import {
	listDirectories,
	type ProcessRecord,
	processSchema,
	readJson,
	readProcess,
	writeRecord,
} from "./store.ts";

const startupSchema = z.object({
	ownerPid: z.int().positive().optional(),
	instance: processSchema.optional(),
});

export type TrackSessionLaunch = (instance: ProcessRecord) => Promise<void>;

function startupPath(paths: SessionPaths) {
	return join(paths.run, "starting.json");
}

export async function readStartingInstance(paths: SessionPaths) {
	return (await readJson(startupPath(paths), startupSchema))?.instance;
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

export async function occupiesSessionSlot(paths: SessionPaths) {
	const startup = await readJson(startupPath(paths), startupSchema);
	const owner = startup?.ownerPid;
	if (owner && isProcessAlive(owner) && (await isPathLocked(paths.lockPath)))
		return true;
	if (liveLaunch(startup?.instance)) return true;
	return profileInUse(paths);
}

async function checkCapacity(paths: SessionPaths, limit: number) {
	const ids = (await listDirectories(dirname(paths.run)))
		.filter((directory) => directory !== paths.run)
		.map((directory) => basename(directory))
		.filter((id) => /^[a-f0-9]{20}$/.test(id));
	const batchSize = 16;
	let occupied = 0;
	for (let i = 0; i < ids.length; i += batchSize) {
		// Keep uncertain owners in the count until they can be identified.
		const inUse = await Promise.all(
			ids
				.slice(i, i + batchSize)
				.map(async (id) =>
					occupiesSessionSlot(sessionPathsById(id)).catch(() => true),
				),
		);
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
	replacing: boolean,
	run: (trackLaunch: TrackSessionLaunch) => Promise<T>,
): Promise<T> {
	const pending = startupPath(paths);
	const ownerPid = process.pid;
	await withPathLock(
		join(dirname(paths.run), "session-admission.lock"),
		async () => {
			const previous = await readStartingInstance(paths);
			if (
				previous &&
				liveLaunch(previous) &&
				(await readProcess(paths.processPath))?.id !== previous.id
			)
				throw startupBusy();
			const limit = await readSessionInstanceLimit();
			if (
				typeof limit === "number" &&
				!(replacing && (await profileInUse(paths)))
			)
				await checkCapacity(paths, limit);
			ensurePrivateDirectory(paths.run);
			await writeRecord(pending, { ownerPid });
		},
	);
	let instance: ProcessRecord | undefined;
	try {
		return await run(async (launch) => {
			if (liveLaunch(instance)) throw startupBusy();
			await writeRecord(pending, { ownerPid, instance: launch });
			instance = launch;
		});
	} finally {
		// Keep the marker for stop if an unpublished daemon or Chrome survived.
		if (
			instance &&
			(await readProcess(paths.processPath))?.id !== instance.id &&
			(liveLaunch(instance) || (await profileInUse(paths).catch(() => true)))
		)
			await writeRecord(pending, { instance });
		else await clearStartingInstance(paths);
	}
}
