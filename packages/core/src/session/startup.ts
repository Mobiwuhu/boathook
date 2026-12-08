export type StartupResult =
	| { ok: true; phase: "prepared" | "ready" }
	| { ok: false; error: string; code: string; exitCode: number };
