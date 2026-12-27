export const daemonPrepareTimeoutMs = 30_000;
export const browserStartTimeoutMs = 45_000;
export const startupCleanupTimeoutMs = 5_000;

export type StartupResult =
	| { ok: true; phase: "prepared" | "ready" }
	| {
			ok: false;
			error: string;
			code: string;
			exitCode: number;
			revision?: string;
	  };
