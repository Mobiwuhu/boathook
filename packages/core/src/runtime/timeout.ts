import { t } from "@boathook/i18n";
export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_NAVIGATION_MS = 60_000;
export const LOAD_WAIT_MS = 5_000;
export const MAX_TIMEOUT_MS = 2_147_483_647;
export const ROLLBACK_TIMEOUT_MS = 1000;

// One queue budget, one execution budget and time to deliver the reply.
export function responseTimeout(budget: number) {
	return Math.min(2 * budget + 1_000, MAX_TIMEOUT_MS);
}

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

export type CommandTimeouts = { timeout?: number; timeoutDefaulted?: boolean };

export function navigationTimeout(
	timeout: number | undefined,
	config: CommandTimeouts | null,
) {
	return timeout ?? (config?.timeoutDefaulted ? undefined : config?.timeout);
}

// A caller-supplied timeout covers the whole command. Only the default
// navigation budget gets a separate window for the optional load event.
export function commandBudget(
	command: string,
	timeout: number | undefined,
	config: CommandTimeouts | null,
) {
	if (command === "goto" && navigationTimeout(timeout, config) === undefined)
		return DEFAULT_NAVIGATION_MS + LOAD_WAIT_MS;
	return resolveTimeout(timeout, config?.timeout);
}

export class ClientDisconnected extends DOMException {
	constructor() {
		super("", "AbortError");
	}
}

// Explicit shutdown owns a bounded drain of its own. Give in-flight work
// that window to finish while rejecting any further browser calls.
export class SessionStop extends DOMException {
	constructor() {
		super("", "AbortError");
	}
}

// A rollback may start after cancellation. Share one deadline across all its
// driver calls so multiple pages cannot multiply the time to release a slot.
export function rollbackSignal() {
	return AbortSignal.timeout(ROLLBACK_TIMEOUT_MS);
}

// Raw driver calls have no command scope. Check before dispatch and before
// committing a reply, including cancellation in the same turn as a success.
export async function driverCall<T>(
	signal: AbortSignal | undefined,
	invoke: () => Promise<T>,
): Promise<T> {
	signal?.throwIfAborted();
	const value = await waitForResult(signal, invoke());
	signal?.throwIfAborted();
	return value;
}

// Stop waiting without cancelling work already sent to the browser or plugin.
// Keep a rejection handler on the original promise even if cancellation wins.
export async function waitForResult<T>(
	signal: AbortSignal | undefined,
	result: T | PromiseLike<T>,
): Promise<T> {
	if (!signal) return result;
	const stopped = Promise.withResolvers<never>();
	const cancel = () => {
		if (!(signal.reason instanceof SessionStop)) stopped.reject(signal.reason);
	};
	if (signal.aborted) cancel();
	else signal.addEventListener("abort", cancel, { once: true });
	try {
		return await Promise.race([stopped.promise, result]);
	} finally {
		signal.removeEventListener("abort", cancel);
	}
}
