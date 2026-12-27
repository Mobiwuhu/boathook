import { z } from "zod";
import { storage } from "../storage/index.ts";

const usageSchema = z.iso.datetime({ precision: 3 });

export function validLastUsed(value: unknown): string | null {
	return usageSchema.safeParse(value).data ?? null;
}

export function readLastUsed(directory: string): string | null {
	return validLastUsed(storage().session(directory).read()?.lastUsedAt);
}

// The daemon owns the clock until the browser has released its profile.
export function createUsageClock(
	lastUsedAt: string | null,
	persist: (time: string) => void,
	now: () => number = Date.now,
) {
	function touch() {
		const next = new Date(now()).toISOString();
		if (!lastUsedAt || next > lastUsedAt) lastUsedAt = next;
	}
	return {
		touch,
		save() {
			if (lastUsedAt) persist(lastUsedAt);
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
