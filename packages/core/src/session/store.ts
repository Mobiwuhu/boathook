import { lstatSync } from "node:fs";
import { readdir, rename } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import { z } from "zod";
import { sessionConfigSchema } from "../config/record.ts";
import { readJson, writeRecord } from "../storage/files.ts";
import { sessionStore, storage } from "../storage/index.ts";
import { stateRoot } from "../storage/paths.ts";
import { profileNameSchema } from "./name.ts";
import { isSessionId, namedId, reseedStage } from "./paths.ts";
import { validLastUsed } from "./usage.ts";

export { readJson, writeRecord };

export const sessionSchema = z.strictObject({
	name: profileNameSchema,
	profileProbe: z.literal(true).optional(),
	template: profileNameSchema.optional(),
	templateVersion: z.uuid().optional(),
	config: sessionConfigSchema,
});

export const processSchema = z.object({
	id: z.string(),
	pid: z.number().int().positive(),
	socketPath: z.string(),
});

const commandActivity = z.object({
	command: z.string(),
	phase: z.enum(["running", "draining"]),
	tabId: z.string().optional(),
	elapsedMs: z.number().int().nonnegative(),
});
export const instanceSchema = processSchema.extend({
	lastUsedAt: z.iso.datetime({ precision: 3 }).nullable().optional(),
	restartRequired: z.boolean().optional(),
	activeCommand: commandActivity.optional(),
	running: z.array(commandActivity).optional(),
	queued: z
		.object({
			count: z.number().int().nonnegative(),
			barrier: z
				.object({
					command: z.string(),
					elapsedMs: z.number().int().nonnegative(),
					waitingFor: z.array(z.string()),
				})
				.optional(),
		})
		.optional(),
	configurationUpdate: z
		.object({
			plugin: z.string(),
			stage: z.enum(["apply", "persist", "rollback"]),
			elapsedMs: z.number().int().nonnegative(),
			stalled: z.boolean(),
		})
		.optional(),
});

export type SessionRecord = z.infer<typeof sessionSchema>;
export type ProcessRecord = z.infer<typeof processSchema>;

// A reseeded profile can contain just the pending authentication state.
export function requireSessionProfile(path: string) {
	const info = lstatSync(path, { throwIfNoEntry: false });
	if (!info?.isDirectory() || info.uid !== process.getuid?.())
		throw new CommandError(
			"SESSION_RECORD_UNREADABLE",
			t("session.store.missingProfile"),
			1,
		);
}

export function readStoredSession(
	directory: string,
	starting = false,
	saved = sessionStore(directory).read(),
) {
	// A crash during rename can leave a row without its directory. Refuse
	// recovery, mutation and automatic deletion until they agree again.
	for (const path of [dirname(directory), directory]) {
		const info = lstatSync(path, { throwIfNoEntry: false });
		if (
			info
				? !info.isDirectory() || info.uid !== process.getuid?.()
				: saved !== null
		)
			throw new CommandError(
				"SESSION_RECORD_UNREADABLE",
				t("session.store.directoryMismatch"),
				1,
			);
	}
	// The session lock serializes profile swaps. A surviving stage after a
	// crash means neither the active login nor eligibility for expiry is known.
	if (lstatSync(reseedStage(directory), { throwIfNoEntry: false }))
		throw new CommandError(
			"SESSION_BUSY",
			t("session.store.unfinishedReseed"),
			3,
		);
	if (!saved) {
		// Only an unpublished launch may have a profile without a saved record.
		if (
			!starting &&
			lstatSync(join(directory, "profile"), { throwIfNoEntry: false })
		)
			throw new CommandError(
				"SESSION_RECORD_UNREADABLE",
				t("session.store.missingRecord"),
				1,
			);
		return null;
	}
	// A short-lived client parses this nested record once. Avoid generating
	// validation code on the first read while retaining the full schema.
	const record = sessionSchema.safeParse(saved.record, { jitless: true });
	if (!record.success)
		throw new CommandError(
			"SESSION_RECORD_UNREADABLE",
			t("session.store.unreadableRecord"),
			1,
		);
	if (namedId(record.data.name) !== basename(directory))
		throw new CommandError(
			"SESSION_RECORD_UNREADABLE",
			t("session.store.directoryMismatch"),
			1,
		);
	return {
		...saved,
		record: record.data,
		lastUsedAt: validLastUsed(saved.lastUsedAt),
	};
}

export type SessionState = NonNullable<ReturnType<typeof readStoredSession>>;

export function readSession(directory: string) {
	return readStoredSession(directory)?.record ?? null;
}

// This file can identify a process for recovery but can never authorize IPC.
const ownerSchema = z.strictObject({ id: z.uuid(), pid: z.int().positive() });
export async function readOwner(paths: {
	ownerPath: string;
	socketPath: string;
}): Promise<ProcessRecord | null> {
	const info = lstatSync(paths.ownerPath, { throwIfNoEntry: false });
	if (!info) return null;
	if (
		!info.isFile() ||
		info.uid !== process.getuid?.() ||
		info.nlink !== 1 ||
		(info.mode & 0o077) !== 0
	)
		throw new CommandError(
			"SESSION_BUSY",
			t("session.request.temporarilyCouldNotConfirmSessionInstance"),
			3,
		);
	const record = await readJson(paths.ownerPath, ownerSchema).catch(() => {
		throw new CommandError(
			"SESSION_BUSY",
			t("session.request.temporarilyCouldNotConfirmSessionInstance"),
			3,
		);
	});
	return record && { ...record, socketPath: paths.socketPath };
}

export async function renameRecordDirectory<T>(
	from: string,
	to: string,
	update: () => T | Promise<T>,
	conflict: Error,
): Promise<T> {
	try {
		await rename(from, to);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		// POSIX only replaces a destination directory when it is empty.
		if (code === "ENOTEMPTY" || code === "EEXIST" || code === "ENOTDIR")
			throw conflict;
		throw error;
	}
	try {
		return await update();
	} catch (error) {
		await rename(to, from);
		throw error;
	}
}

export async function listDirectories(directory: string): Promise<string[]> {
	const entries = await readdir(directory, { withFileTypes: true }).catch(
		(error) => {
			if (error.code === "ENOENT") return [];
			throw error;
		},
	);
	return entries
		.filter((entry) => entry.isDirectory())
		.map((entry) => join(directory, entry.name));
}

export async function sessionDirectories(keys?: Iterable<string>) {
	const root = stateRoot();
	const base = join(root, "sessions");
	// Include interrupted launches and orphan profiles in the inventory. Never
	// use a database value as a filesystem path without validating the key.
	const dirs = new Set(await listDirectories(base));
	for (const key of keys ?? storage().sessionKeys(root)) {
		if (!isSessionId(key))
			throw new CommandError(
				"SESSION_RECORD_UNREADABLE",
				t("session.store.unreadableRecord"),
				1,
			);
		dirs.add(join(base, key));
	}
	return [...dirs];
}

// Resource collection needs every reference, even when the CLI can show a partial list.
export async function listSessionRecords(): Promise<SessionRecord[]> {
	const records = (await sessionDirectories()).map(readSession);
	return records.filter((record) => record !== null);
}
