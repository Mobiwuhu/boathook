import { inspectProcess } from "../runtime/process-identity.ts";
import { MAX_TIMEOUT_MS } from "../runtime/timeout.ts";

export const stopDrainMs = 5_000;

export function isSessionDaemonProcess(pid: number, marker: string) {
	const identity = inspectProcess(pid);
	return (
		identity?.hasArgument("--boathook-daemon") && identity.hasArgument(marker)
	);
}

export function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

export type IdleTimer = {
	reset: () => void;
	clear: () => void;
};

export function createIdleTimer(
	idleTimeoutMs: number,
	onExpiry: () => void,
): IdleTimer {
	let handle: ReturnType<typeof setTimeout> | null = null;

	// Bun, like Node, would otherwise treat a timeout over 2^31-1 as 1 ms.
	function start(remaining = idleTimeoutMs) {
		if (remaining <= 0) return;
		handle =
			remaining <= MAX_TIMEOUT_MS
				? setTimeout(onExpiry, remaining)
				: setTimeout(() => start(remaining - MAX_TIMEOUT_MS), MAX_TIMEOUT_MS);
	}

	function reset() {
		if (handle !== null) clearTimeout(handle);
		start();
	}

	function clear() {
		if (handle !== null) {
			clearTimeout(handle);
			handle = null;
		}
	}

	start();
	return { reset, clear };
}
