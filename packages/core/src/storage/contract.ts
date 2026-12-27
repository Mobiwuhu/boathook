import type { SessionRecord } from "../session/store.ts";
import type { TabSnapshot } from "../session/tab-state.ts";

// A source revision covers the editor's exact input, including comments.
// Revision zero means that no settings have been saved yet.
export interface SettingsStore {
	readonly location: string;
	read(): { source: string; revision: number } | null;
	replace(source: string, expected: number): number;
}

// Check untrusted persisted values against the owning domain's schemas.
export interface StoredSession {
	readonly revision: string;
	readonly record: unknown;
	readonly tabs: unknown;
	readonly lastUsedAt: string | null;
}

// Revisions identify one published record, even across removal and reuse
// of a name. A new publication or record change fences older writers.
export interface SessionStore {
	readonly location: string;
	read(): StoredSession | null;
	// Revoke the previous idle clock before changing a live profile.
	claim(expected: string): string;
	publish(
		expected: string | null,
		record: SessionRecord,
		tabs: TabSnapshot,
	): string;
	// Rename and plugin changes preserve the latest tabs and idle clock.
	replace(expected: string, record: SessionRecord): string;
	reset(expected: string, record: SessionRecord, lastUsedAt: string): string;
	checkpoint(expected: string, tabs: TabSnapshot): void;
	saveUsage(expected: string, lastUsedAt: string): void;
}

export interface Storage {
	settings(root: string): SettingsStore;
	session(directory: string): SessionStore;
}
