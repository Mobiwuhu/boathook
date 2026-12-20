import { t } from "@boathook/i18n";
export const DEFAULT_TIMEOUT_MS = 30_000;
export const MAX_TIMEOUT_MS = 2_147_483_647;

// Leave time for a browser diagnostic before the outer command deadline.
// A zero Playwright timeout disables its timer, so an expired call must fail.
export function browserTimeout(deadline?: number) {
	if (deadline === undefined) return DEFAULT_TIMEOUT_MS;
	const remaining = deadline - performance.now();
	if (remaining <= 0) throw new CommandTimeout(0);
	return Math.max(1, Math.floor(remaining - Math.min(250, remaining / 10)));
}

export class CommandTimeout extends Error {
	constructor(readonly ms: number) {
		super(t("runtime.timeout.commandTimedOutAfterMs", { ms }));
	}
}

/**
 * Wrap an async operation with a timeout. Rejects with a descriptive error
 * if the operation exceeds `ms` milliseconds.
 */
export async function withTimeout<T>(
	fn: (deadline: number) => Promise<T>,
	ms: number,
): Promise<T> {
	const effectiveMs = ms > 0 ? ms : DEFAULT_TIMEOUT_MS;
	const deadline = performance.now() + effectiveMs;

	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(
			() => reject(new CommandTimeout(effectiveMs)),
			effectiveMs,
		);
	});

	try {
		return await Promise.race([fn(deadline), timeout]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Resolve the timeout to use, following three-tier precedence:
 * 1. CLI --timeout flag (highest)
 * 2. Config file timeout
 * 3. Hardcoded default (30s)
 */
export function resolveTimeout(
	cliTimeout: number | undefined,
	configTimeout: number | undefined,
): number {
	if (cliTimeout && cliTimeout > 0) return cliTimeout;
	if (configTimeout && configTimeout > 0) return configTimeout;
	return DEFAULT_TIMEOUT_MS;
}
