import { z } from "incur";
import writeFileAtomic from "write-file-atomic";
import { readJson } from "../storage/files.ts";

const usageSchema = z.object({ lastUsedAt: z.iso.datetime({ precision: 3 }) });

export async function readLastUsed(path: string): Promise<string | null> {
	const record = await readJson(path, usageSchema).catch((error: unknown) => {
		if (error instanceof SyntaxError || error instanceof z.ZodError)
			return null;
		throw error;
	});
	return record?.lastUsedAt ?? null;
}

// One daemon owns this directory. Compare and atomically replace without an
// await between the two, so a slower tab cannot publish an older timestamp.
export async function createUsageClock(
	path: string,
	now: () => number = Date.now,
) {
	let lastUsedAt = await readLastUsed(path);
	function touch() {
		const next = new Date(now()).toISOString();
		if (lastUsedAt && next <= lastUsedAt) return;
		// A failed disk write must not let a stale cleanup request match the
		// activity of a running session.
		lastUsedAt = next;
		writeFileAtomic.sync(path, `${JSON.stringify({ lastUsedAt: next })}\n`, {
			mode: 0o600,
			fsync: false,
		});
	}
	return {
		touch,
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
