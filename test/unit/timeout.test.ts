import { describe, expect, test } from "bun:test";
import {
	commandTimings,
	remainingMs,
	resolveTimeout,
	stepSignal,
	stepTimeout,
	withTimeout,
} from "../../packages/core/src/runtime/timeout.ts";

describe("withTimeout", () => {
	test("returns result when operation completes within timeout", async () => {
		const result = await withTimeout(() => Promise.resolve("done"), 1000);
		expect(result).toBe("done");
	});

	test("throws timeout error when operation exceeds timeout", async () => {
		const slow = () =>
			new Promise<string>((resolve) => setTimeout(() => resolve("late"), 5000));

		await expect(withTimeout(slow, 50)).rejects.toThrow(
			"Command timed out after 50ms",
		);
	});

	test("includes timeout value in error message", async () => {
		const slow = () => new Promise<never>(() => {});

		try {
			await withTimeout(slow, 123);
			expect.unreachable("should have thrown");
		} catch (err) {
			expect((err as Error).message).toBe("Command timed out after 123ms");
		}
	});

	test("timeout of 0 uses default timeout", async () => {
		// Should not hang — 0 is treated as default, not infinite
		const result = await withTimeout(() => Promise.resolve("ok"), 0);
		expect(result).toBe("ok");
	});
});

test("command defaults are independent of unscoped browser operations", () => {
	expect(commandTimings({})).toEqual({
		queueMs: 25_000,
		executionMs: 25_000,
		responseMs: 51_000,
	});
	expect(stepTimeout()).toBe(30_000);
});

test("optional waits respect a local cap and never extend an expired deadline", () => {
	const deadline = performance.now() + 5_000;
	expect(remainingMs(deadline, { maxMs: 500 })).toBe(500);
	expect(remainingMs(deadline, { reserveMs: 4_000 })).toBeLessThanOrEqual(
		1_000,
	);
	expect(remainingMs(deadline, { reserveMs: 6_000 })).toBe(0);
	expect(stepTimeout(deadline, 500)).toBe(500);
	expect(stepTimeout(deadline, 10_000)).toBeLessThanOrEqual(4_750);
	expect(() => stepTimeout(performance.now() - 1, 500)).toThrow();
});

test("external waits stop at the shared deadline or on cancellation", async () => {
	const stop = new AbortController();
	const signal = stepSignal({
		signal: stop.signal,
		executionDeadline: performance.now() + 5000,
	});
	stop.abort(new Error("stopped"));
	expect(signal.reason).toBe(stop.signal.reason);
	expect(() =>
		stepSignal({ executionDeadline: performance.now() - 1 }),
	).toThrow();
	const short = stepSignal({ executionDeadline: performance.now() + 50 });
	await new Promise<void>((done) =>
		short.addEventListener("abort", () => done(), { once: true }),
	);
	expect(short.reason.name).toBe("TimeoutError");
});

describe("resolveTimeout", () => {
	test("returns CLI timeout when provided", () => {
		expect(resolveTimeout(5000, 10000)).toBe(5000);
	});

	test("returns config timeout when no CLI timeout", () => {
		expect(resolveTimeout(undefined, 10000)).toBe(10000);
	});

	test("returns default when neither CLI nor config timeout", () => {
		expect(resolveTimeout(undefined, undefined)).toBe(25_000);
	});

	test("CLI timeout overrides config timeout", () => {
		expect(resolveTimeout(3000, 60000)).toBe(3000);
	});

	test("treats 0 CLI timeout as unset (falls through to config)", () => {
		expect(resolveTimeout(0, 10000)).toBe(10000);
	});

	test("treats 0 config timeout as unset (falls through to default)", () => {
		expect(resolveTimeout(undefined, 0)).toBe(25_000);
	});
});
