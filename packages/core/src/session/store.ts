import { readdir, rename } from "node:fs/promises";
import { basename, join } from "node:path";
import { t } from "@boathook/i18n";
import { z } from "zod";
import { sessionConfigSchema } from "../config/record.ts";
import { readJson, writeRecord } from "../storage/files.ts";
import { stateRoot } from "../storage/paths.ts";
import { profileNameSchema } from "./name.ts";
import { namedId } from "./paths.ts";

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

export function readSession(path: string) {
	// A short-lived client parses this nested record once. Avoid generating
	// validation code on the first read while retaining the full schema.
	return readJson(path, sessionSchema, { jitless: true });
}

export function readProcess(path: string) {
	return readJson(path, processSchema);
}

export async function renameRecordDirectory(
	from: string,
	to: string,
	recordPath: string,
	record: object,
	conflict: Error,
): Promise<void> {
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
		await writeRecord(recordPath, record);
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

export function sessionDirectories() {
	return listDirectories(join(stateRoot(), "sessions"));
}

export async function readStoredSession(directory: string) {
	const record = await readSession(join(directory, "session.json"));
	if (record && namedId(record.name) !== basename(directory))
		throw new Error(t("session.store.directoryMismatch"));
	return record;
}

// Resource collection needs every reference, even when the CLI can show a partial list.
export async function listSessionRecords(): Promise<SessionRecord[]> {
	const records = await Promise.all(
		(await sessionDirectories()).map(readStoredSession),
	);
	return records.filter((record) => record !== null);
}
