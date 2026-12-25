import { t } from "@boathook/i18n";
export const DEFAULT_COMMAND_TIMEOUT_MS = 25_000;
export const DEFAULT_OPERATION_TIMEOUT_MS = 30_000;
export const MAX_TIMEOUT_MS = 2_147_483_647;
export const ROLLBACK_TIMEOUT_MS = 1000;

// All deadlines use the monotonic clock. Optional work may be skipped at zero.
export function remainingMs(
	deadline: number | undefined,
	{
		maxMs = Infinity,
		reserveMs = 0,
	}: { maxMs?: number; reserveMs?: number } = {},
) {
	const left =
		deadline === undefined
			? Infinity
			: deadline - performance.now() - reserveMs;
	return Math.max(0, Math.min(left, maxMs));
}

// Optional work must leave room for the original command receipt.
export function optionalWaitMs(deadline: number | undefined, maxMs: number) {
	return Math.floor(remainingMs(deadline, { maxMs, reserveMs: 50 }));
}

// Required steps need time to report a specific failure before the command expires.
// A zero Playwright timeout would disable its timer. Never dispatch after expiry.
export function stepTimeout(deadline?: number, maxMs = Infinity) {
	const left = remainingMs(deadline);
	if (left <= 0) throw new CommandTimeout(0);
	const available =
		deadline === undefined
			? DEFAULT_OPERATION_TIMEOUT_MS
			: left - Math.min(250, left / 10);
	return Math.max(1, Math.floor(Math.min(available, maxMs)));
}

export type ExecutionScope = {
	executionDeadline?: number;
	signal?: AbortSignal;
};

export function stepSignal({ executionDeadline, signal }: ExecutionScope) {
	const timeout = AbortSignal.timeout(stepTimeout(executionDeadline));
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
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
	const effectiveMs = ms > 0 ? ms : DEFAULT_OPERATION_TIMEOUT_MS;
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

export function resolveTimeout(cliMs?: number, fallbackMs?: number): number {
	if (cliMs && cliMs > 0) return cliMs;
	return fallbackMs && fallbackMs > 0 ? fallbackMs : DEFAULT_COMMAND_TIMEOUT_MS;
}

// A command owns its execution default. Waiting for admission uses the session
// budget. The client must allow both phases and delivery of the reply.
export function commandTimings({
	cliMs,
	configMs,
	defaultTimeoutMs,
}: {
	cliMs?: number;
	configMs?: number;
	defaultTimeoutMs?: number;
}) {
	const queueMs = resolveTimeout(cliMs, configMs);
	const executionMs = resolveTimeout(cliMs, defaultTimeoutMs ?? configMs);
	const responseMs = Math.min(queueMs + executionMs + 1_000, MAX_TIMEOUT_MS);
	return { queueMs, executionMs, responseMs };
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
