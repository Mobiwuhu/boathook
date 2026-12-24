import { isDeepStrictEqual } from "node:util";
import type { TabSnapshot } from "../session/tab-state.ts";
import { writeRecord } from "../storage/files.ts";

/** One writer per daemon. Only a completed write can suppress a later snapshot. */
export function createTabCheckpoint(
	path: string,
	snapshot: () => TabSnapshot,
	failed: (error: unknown) => void,
) {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let pending = Promise.resolve();
	let saved: TabSnapshot | undefined;
	function write(force: boolean) {
		const writing = pending.then(async () => {
			const current = snapshot();
			if (!force && isDeepStrictEqual(current, saved)) return;
			await writeRecord(path, current);
			saved = current;
		});
		pending = writing.catch(failed);
		return writing;
	}
	return {
		schedule() {
			timer ??= setTimeout(() => {
				timer = undefined;
				void write(false);
			}, 125);
		},
		cancel() {
			clearTimeout(timer);
			timer = undefined;
		},
		// Startup and stop must verify that a checkpoint can actually be written.
		save: () => write(true),
		drain: () => pending,
	};
}
