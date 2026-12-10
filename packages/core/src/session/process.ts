export const DEFAULT_SESSION_IDLE_SECONDS = 24 * 60 * 60;
export const stopDrainMs = 5_000;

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

	function start() {
		if (idleTimeoutMs > 0) {
			handle = setTimeout(onExpiry, idleTimeoutMs);
		}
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
