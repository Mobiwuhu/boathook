import { expect, mock, test } from "bun:test";
import { CommandScheduler } from "../packages/core/src/daemon/scheduler.ts";
import {
	CommandSupervisor,
	type ExecuteCommand,
} from "../packages/core/src/daemon/supervisor.ts";
import type { Response } from "../packages/core/src/ipc/protocol.ts";
import {
	childOperation,
	onInterrupt,
} from "../packages/core/src/runtime/operation.ts";
import { CommandTimeout } from "../packages/core/src/runtime/timeout.ts";

const gate = () => Promise.withResolvers<void>();
function fixture(graceMs = 40) {
	const failed = gate();
	const fail = mock((_error?: unknown) => failed.resolve());
	const watch = mock((_deadline?: number) => {});
	const supervisor = new CommandSupervisor({ graceMs, fail, watch });
	const queue = new CommandScheduler(supervisor.start, () => {});
	const run = (
		invoke: (execute: ExecuteCommand) => Promise<void>,
		tab?: string,
	) =>
		queue.enqueue(
			tab ? { select: () => tab, bind: () => invoke } : { run: invoke },
		);
	return { queue, run, supervisor, fail, failed: failed.promise, watch };
}

test.each([
	"exclusive",
	"pinned",
	"child",
])("a stream needs no scheduler support (%s)", async (mode) => {
	const { run, queue, fail, supervisor } = fixture();
	const cancelled = gate(),
		flushed = gate();
	const cancel = mock(() => {
		cancelled.resolve();
		return flushed.promise;
	});
	const stream = new ReadableStream({ cancel });
	const reader = stream.getReader();
	async function consume(): Promise<Response> {
		const retire = onInterrupt(() => reader.cancel());
		try {
			await reader.read();
			return { ok: true };
		} finally {
			retire?.();
		}
	}
	try {
		await run(
			async (execute) => {
				if (mode === "child")
					await execute(
						"batch",
						async ({ signal }) => {
							const child = childOperation(signal, 10, consume);
							await expect(child.result).rejects.toBeInstanceOf(CommandTimeout);
							return { ok: true };
						},
						10000,
					);
				else
					expect(await execute("consume", consume, 10)).toMatchObject({
						code: "COMMAND_OUTCOME_UNKNOWN",
					});
			},
			mode === "pinned" ? "A" : undefined,
		);
		expect(supervisor.activeCommand?.phase).toBe("draining");
		await cancelled.promise;
		expect(supervisor.activeCommand?.phase).toBe("recovering");
		if (mode === "pinned") expect(await run(async () => {}, "B")).toBe(true);
		expect(
			await queue.enqueue({ select: () => "A", bind: () => async () => {} }, 5),
		).toBe(false);
	} finally {
		flushed.resolve();
		await queue.waitForActiveRequests(500);
		reader.releaseLock();
	}
	expect(queue.busy).toBe(false);
	expect(cancel).toHaveBeenCalledTimes(1);
	expect(fail).not.toHaveBeenCalled();
});

test("a borrowed use has its own deadline and cannot retire a sibling", async () => {
	const { queue, run, supervisor, watch, fail } = fixture();
	const reading = gate(),
		peer = gate(),
		armed = gate();
	const interrupt = mock(async () => {
		reading.resolve();
	});
	const other = mock(async () => {});
	let peerSignal: AbortSignal | undefined;
	const request = run(async (execute) => {
		await execute(
			"batch",
			async ({ signal, tryRead }) => {
				const slow = childOperation(signal, 5000, async (s) => {
					peerSignal = s;
					onInterrupt(other, "C");
					await peer.promise;
				});
				const peerDeadline = watch.mock.calls.at(-1)?.[0];
				const read = tryRead?.("B", () =>
					childOperation(signal, 15, async () => {
						onInterrupt(interrupt, "B");
						await reading.promise;
					}),
				);
				expect(watch.mock.calls.at(-1)?.[0]).toBeLessThan(peerDeadline ?? 0);
				await expect(read).rejects.toBeInstanceOf(CommandTimeout);
				await childOperation(signal, 100, async () => {}).settled;
				expect(supervisor.activeCommand).toMatchObject({
					phase: "draining",
					tabId: "B",
				});
				armed.resolve();
				await slow.result;
				return { ok: true };
			},
			10000,
		);
	}, "A");
	try {
		await Promise.race([armed.promise, request]);
		await reading.promise;
		expect(await run(async () => {}, "B")).toBe(true);
		await Bun.sleep(100);
		expect(supervisor.activeCommand?.phase).toBe("running");
		expect(watch.mock.calls.at(-1)?.[0]).toBeGreaterThan(
			performance.now() + 1000,
		);
		expect(peerSignal?.aborted).toBe(false);
		expect(other).not.toHaveBeenCalled();
		expect(interrupt).toHaveBeenCalledTimes(1);
		expect(fail).not.toHaveBeenCalled();
	} finally {
		peer.resolve();
		await request;
		await queue.waitForActiveRequests(500);
	}
	expect(watch.mock.calls.at(-1)).toEqual([undefined]);
});

test("a timeout from an inner await cannot rearm recovery while sending", async () => {
	const { run, queue, supervisor, fail } = fixture(10);
	const sending = gate(),
		sent = gate();
	const close = mock(async () => {});
	const reply = run(async (execute) => {
		await execute(
			"first",
			async () => {
				onInterrupt(close);
				throw new CommandTimeout(1);
			},
			1000,
		);
		sending.resolve();
		await sent.promise;
	}, "A");
	try {
		await sending.promise;
		expect(await queue.waitForActiveRequests(200)).toBe(true);
		await run(async (execute) => {
			await execute("second", async () => {
				await Bun.sleep(40);
				expect(supervisor.activeCommand?.command).toBe("second");
				return { ok: true };
			});
		}, "A");
		expect(close).not.toHaveBeenCalled();
		expect(fail).not.toHaveBeenCalled();
	} finally {
		sent.resolve();
		await reply;
	}
});

test.each([
	"deadline",
	"outer",
])("cleanup started by %s cancellation belongs to the cancelled child", async (cause) => {
	const { run, queue, fail, failed } = fixture();
	const ready = gate(),
		cleaned = gate();
	const source = new AbortController();
	const interrupt = mock(async () => cleaned.resolve());
	const request = run(async (execute) => {
		await execute(
			"parent",
			async () => {
				const child = childOperation(source.signal, 20, async (signal) => {
					signal.addEventListener(
						"abort",
						() => {
							onInterrupt(interrupt, "cleanup");
						},
						{ once: true },
					);
					ready.resolve();
					await cleaned.promise;
				});
				await child.result.catch(() => {});
				await child.settled;
				return { ok: true };
			},
			5000,
		);
	});
	try {
		await ready.promise;
		if (cause === "outer") source.abort();
		await Promise.race([failed, cleaned.promise]);
		expect(interrupt).toHaveBeenCalledTimes(1);
		expect(fail).not.toHaveBeenCalled();
	} finally {
		cleaned.resolve();
		await request;
		await queue.waitForActiveRequests(500);
	}
});

test("an ended use cannot authorize closing the resource during host cleanup", async () => {
	const { run, queue, fail, failed } = fixture(10);
	const host = gate();
	const close = mock(async () => {});
	await run(async (execute) => {
		await execute(
			"cleanup",
			async () => {
				const retire = onInterrupt(close);
				retire?.();
				await host.promise;
				return { ok: true };
			},
			10,
		);
	}, "A");
	try {
		await failed;
		expect(queue.busy).toBe(true);
		expect(close).not.toHaveBeenCalled();
		expect(fail).toHaveBeenCalledTimes(1);
	} finally {
		host.resolve();
		await queue.waitForActiveRequests(200);
	}
});

test("unconfirmed interruption escalates once and keeps admission until both settle", async () => {
	const { queue, run, fail, failed } = fixture(15);
	const blocked = gate(),
		close = gate();
	await run(async (execute) => {
		await execute(
			"blocked",
			async () => {
				onInterrupt(() => close.promise);
				await blocked.promise;
				return { ok: true };
			},
			10,
		);
	}, "A");
	await failed;
	expect(fail).toHaveBeenCalledTimes(1);
	close.resolve();
	expect(await queue.waitForActiveRequests(10)).toBe(false);
	blocked.resolve();
	expect(await queue.waitForActiveRequests(200)).toBe(true);
});

test("parent cancellation reaches a child but overlapping deadlines claim it only once", async () => {
	const { queue, run, fail } = fixture(50);
	const interrupted = gate(),
		finish = gate();
	const stop = mock(async () => {
		interrupted.resolve();
		await finish.promise;
	});
	const childAborted = gate();
	await run(async (execute) => {
		await execute(
			"parent",
			async ({ signal }) => {
				const child = childOperation(signal, 20, async (childSignal) => {
					childSignal.addEventListener("abort", () => childAborted.resolve(), {
						once: true,
					});
					onInterrupt(stop);
					await finish.promise;
				});
				await child.result.catch(() => {});
				await child.settled;
				return { ok: true };
			},
			10,
		);
	});
	await childAborted.promise;
	await interrupted.promise;
	await Bun.sleep(20);
	finish.resolve();
	expect(await queue.waitForActiveRequests(200)).toBe(true);
	expect(stop).toHaveBeenCalledTimes(1);
	expect(fail).not.toHaveBeenCalled();
});

test("an early result leaves the deadline covering a child with no timeout", async () => {
	const { queue, run, fail, watch } = fixture(30);
	const pending = gate();
	const close = mock(async () => {
		pending.resolve();
	});
	await run(async (execute) => {
		await execute(
			"parent",
			async ({ signal }) => {
				childOperation(signal, undefined, async () => {
					onInterrupt(close);
					await pending.promise;
				});
				return { ok: true };
			},
			20,
		);
	});
	try {
		expect(queue.busy).toBe(true);
		expect(watch.mock.calls.at(-1)?.[0]).toBeDefined();
		expect(await queue.waitForActiveRequests(500)).toBe(true);
		expect(close).toHaveBeenCalledTimes(1);
		expect(fail).not.toHaveBeenCalled();
	} finally {
		pending.resolve();
	}
});

test("a cleanup failure is reported before the reservation becomes available", async () => {
	const { queue, run, fail } = fixture(20);
	const broken = new Error("cannot stop");
	const waiting = gate();
	await run(async (execute) => {
		await execute(
			"consume",
			async () => {
				onInterrupt(async () => {
					waiting.resolve();
					throw broken;
				});
				await waiting.promise;
				return { ok: true };
			},
			10,
		);
	});
	expect(await queue.waitForActiveRequests(500)).toBe(true);
	expect(fail.mock.calls).toEqual([[broken]]);
});
