import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import type { LaunchPlan } from "../session/navigation.ts";
import type { ProcessRecord, SessionRecord } from "../session/store.ts";
import type { TabSnapshot } from "../session/tab-state.ts";
import { createUsageClock } from "../session/usage.ts";
import { sessionStore } from "../storage/index.ts";

// Claim the launcher's observed revision before Chrome can touch the profile.
// Only this daemon's own successful publications can advance its write access.
export function createSessionWriter(
	directory: string,
	previous: LaunchPlan["previous"],
	now: () => number = Date.now,
	instance?: ProcessRecord,
) {
	const store = sessionStore(directory);
	const token = randomBytes(32).toString("hex");
	const claimed = instance
		? store.beginStart(previous?.revision ?? null, instance, token)
		: previous && store.claim(previous.revision);
	let revision: string | undefined;
	function published() {
		if (!revision)
			throw new CommandError(
				"SESSION_RECORD_UNREADABLE",
				t("session.store.missingRecord"),
				1,
			);
		return revision;
	}
	return {
		token,
		release() {
			if (instance) store.finishStop(instance.id);
		},
		get revision() {
			return revision ?? claimed ?? undefined;
		},
		publish(record: SessionRecord, tabs: TabSnapshot) {
			revision = store.publish(revision ?? claimed, record, tabs, instance?.id);
		},
		replace(record: SessionRecord) {
			revision = store.replace(published(), record);
		},
		checkpoint(tabs: TabSnapshot, reason?: "stop") {
			store.checkpoint(published(), tabs, reason);
		},
		usage: createUsageClock(
			previous?.lastUsedAt ?? null,
			(time) => {
				const current = published();
				if (instance)
					store.finishStop(instance.id, {
						revision: current,
						lastUsedAt: time,
					});
				else store.saveUsage(current, time);
			},
			now,
		),
	};
}

export type PersistTabs = (tabs: TabSnapshot, reason?: "stop") => void;

/** One writer per daemon. Only a completed write can suppress a later snapshot. */
export function createTabCheckpoint(
	persist: PersistTabs,
	snapshot: () => TabSnapshot,
	failed: (error: unknown) => void,
	saved?: TabSnapshot,
) {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let pending = Promise.resolve();
	function write(reason?: "stop") {
		const writing = pending.then(() => {
			const current = snapshot();
			if (!reason && isDeepStrictEqual(current, saved)) return;
			persist(current, reason);
			saved = current;
		});
		pending = writing.catch(failed);
		return writing;
	}
	return {
		schedule() {
			timer ??= setTimeout(() => {
				timer = undefined;
				void write();
			}, 125);
		},
		cancel() {
			clearTimeout(timer);
			timer = undefined;
		},
		// Stop must verify that a checkpoint can actually be written.
		save: () => write("stop"),
		drain: () => pending,
	};
}
