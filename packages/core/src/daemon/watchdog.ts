import { writeSync } from "node:fs";
import { t } from "@boathook/i18n";
import {
	profileBrowserProcess,
	terminateOwnedChrome,
} from "../browser/close.ts";

// Synchronous user code can starve the daemon's timers. Sleep on one shared
// deadline until it changes, without polling the browser or the main thread.
self.onmessage = async ({
	data,
}: {
	data: { clock: BigInt64Array; profile: string; marker: string };
}) => {
	const { clock, profile, marker } = data;
	while (true) {
		const deadline = Atomics.load(clock, 0);
		const left =
			deadline === 0n
				? Infinity
				: Number(deadline) - performance.timeOrigin - performance.now();
		if (left > 0) {
			Atomics.wait(clock, 0, deadline, Math.ceil(left));
			continue;
		}
		const chrome = await profileBrowserProcess(profile).catch(() => undefined);
		// A completed command may have disarmed us during the profile check.
		if (Atomics.compareExchange(clock, 0, deadline, -1n) !== deadline) continue;
		try {
			writeSync(
				2,
				t("daemon.watchdog.errorCommandRecoveryDeadlineExceededRetaining"),
			);
			terminateOwnedChrome(chrome, marker);
		} finally {
			process.kill(process.pid, "SIGKILL");
		}
		return;
	}
};
