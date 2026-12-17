import { rm } from "node:fs/promises";
import { z } from "incur";
import { readJson, writeRecord } from "../storage/files.ts";

const usageSchema = z.object({ lastUsedAt: z.iso.datetime({ precision: 3 }) });

export async function readLastUsed(path: string): Promise<string | null> {
	const record = await readJson(path, usageSchema).catch((error: unknown) => {
		if (error instanceof SyntaxError || error instanceof z.ZodError)
			return null;
		throw error;
	});
	return record?.lastUsedAt ?? null;
}

export function saveLastUsed(path: string, lastUsedAt: string) {
	return writeRecord(path, { lastUsedAt });
}

// Revoke the last checkpoint before opening Chrome. Only a clean shutdown
// publishes another one. Until then the daemon is the sole activity source.
export async function createUsageClock(
	path: string,
	now: () => number = Date.now,
) {
	let lastUsedAt = await readLastUsed(path);
	await rm(path, { force: true });
	function touch() {
		const next = new Date(now()).toISOString();
		if (!lastUsedAt || next > lastUsedAt) lastUsedAt = next;
	}
	return {
		touch,
		async save() {
			if (lastUsedAt) await saveLastUsed(path, lastUsedAt);
		},
		get lastUsedAt() {
			return lastUsedAt;
		},
	};
}

export function isIdle(
	session: {
		state: string;
		lastUsedAt: string | null;
		activeCommand?: unknown;
	},
	cutoff: number,
) {
	return (
		session.state !== "unknown" &&
		!session.activeCommand &&
		session.lastUsedAt !== null &&
		Date.parse(session.lastUsedAt) <= cutoff
	);
}
