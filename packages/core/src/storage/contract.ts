import type { ProcessRecord, SessionRecord } from "../session/store.ts";
import type { TabSnapshot } from "../session/tab-state.ts";

export type CleanupState = {
	entry?: string;
	worker?: { id: string; pid: number; revision: string };
};

// A source revision covers the editor's exact input, including comments.
// Revision zero means that no settings have been saved yet.
export interface SettingsStore {
	readCleanup(): unknown;
	saveCleanup(state: CleanupState): void;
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

export type StartReservation = {
	name: string;
	ownerPid?: number;
	instance?: ProcessRecord;
};
export type Endpoint = ProcessRecord & { token: string };

// Read-only materialized rows. No connection may survive the inventory read.
export type SessionSnapshot = {
	starting: boolean;
	saved: StoredSession | null;
	reservation: unknown;
	endpoint: Endpoint | null;
};
export interface SessionInventory {
	keys: Iterable<string>;
	// Decode each row independently so a damaged session cannot hide its peers.
	get(key: string): SessionSnapshot;
}

// Revisions identify one published record, even across removal and reuse
// of a name. A new publication or record change fences older writers.
export interface SessionStore {
	// A pending launch may overlap a predecessor until the old browser exits.
	reserve(value: StartReservation): void;
	reservation(): unknown;
	clearReservation(): void;
	endpoint(): Endpoint | null;
	readonly location: string;
	read(): StoredSession | null;
	// Revoke the previous idle clock before changing a live profile.
	claim(expected: string): string;
	// Register a starting instance and fence any previous daemon together.
	beginStart(
		expected: string | null,
		instance: ProcessRecord,
		token: string,
	): string | null;
	// A clean shutdown commits the idle clock with the matching unregister.
	finishStop(
		instanceId: string,
		activity?: { revision: string; lastUsedAt: string },
	): void;
	rename(expected: string, nextKey: string, name: string): string;
	remove(expected: string): void;
	// Publish the first tabs, effective settings and activation as one change.
	publish(
		expected: string | null,
		record: SessionRecord,
		tabs: TabSnapshot,
		instanceId?: string,
	): string;
	// Plugin changes preserve the latest tabs and idle clock.
	replace(expected: string, record: SessionRecord): string;
	reset(expected: string, record: SessionRecord, lastUsedAt: string): string;
	checkpoint(expected: string, tabs: TabSnapshot, reason?: "stop"): void;
	saveUsage(expected: string, lastUsedAt: string): void;
}

export type TemplateSnapshot = {
	name: string;
	version: string;
	url?: string;
	state: "unchecked" | "ready";
	savedAt: string;
};
export type LoginDraft = { name: string; loginSession: string; url: string };
export interface TemplateStore {
	read(key: string): { saved: unknown; draft: unknown } | null;
	keys(): string[];
	// An absent catalog is not evidence that old profiles can be removed.
	versions(): string[] | null;
	countSaved(): number;
	hasLoginSession(name: string): boolean;
	saveDraft(key: string, draft: LoginDraft, expected?: string): void;
	clearDraft(key: string, expected?: string): void;
	publish(key: string, snapshot: TemplateSnapshot, limit?: number): boolean;
	remove(key: string, version: string): void;
	rename(key: string, version: string, nextKey: string, name: string): void;
}

export interface Storage {
	settings(root: string): SettingsStore;
	session(root: string, key: string): SessionStore;
	sessionKeys(root: string): string[];
	sessionInventory(root: string): SessionInventory;
	templates(root: string): TemplateStore;
}
