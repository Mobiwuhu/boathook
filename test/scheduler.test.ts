import { describe, expect, mock, test } from "bun:test";
import {
	CommandScheduler,
	controlLane,
} from "../packages/core/src/daemon/scheduler.ts";
import type { Response } from "../packages/core/src/ipc/protocol.ts";

describe("command scheduler", () => {
	test("keeps a completed operation busy until its reply is sent", async () => {
		const settled = mock(() => {});
		const scheduler = new CommandScheduler(settled);
		const replying = Promise.withResolvers<void>();
		const sent = Promise.withResolvers<void>();
		const request = scheduler.enqueue(async (execute) => {
			await execute("title", async () => ({
				ok: true,
				data: "done",
			}));
			replying.resolve();
			await sent.promise;
		});
		await replying.promise;
		try {
			expect(scheduler.busy).toBe(true);
			expect(settled).not.toHaveBeenCalled();
			expect(await scheduler.waitForActiveRequests(20)).toBe(false);
		} finally {
			sent.resolve();
			await request;
			await scheduler.waitForActiveRequests(1000);
		}
		expect(scheduler.busy).toBe(false);
		expect(settled).toHaveBeenCalledTimes(1);
	});

	test("a timed-out operation owns the queue until it actually settles", async () => {
		const scheduler = new CommandScheduler(() => {});
		const lane = {};
		const operation = Promise.withResolvers<Response>();
		let response: Response | undefined;
		const aborted = mock(() => {});
		const first = scheduler.enqueue(
			async (execute) => {
				response = await execute(
					"run",
					({ signal }) => {
						signal.addEventListener("abort", aborted, { once: true });
						return operation.promise;
					},
					20,
				);
			},
			undefined,
			lane,
		);
		await first;
		expect(response).toMatchObject({ code: "COMMAND_OUTCOME_UNKNOWN" });
		const next = mock(async () => {});
		const second = scheduler.enqueue(next, undefined, lane);
		try {
			expect(aborted).toHaveBeenCalledTimes(1);
			expect(scheduler.activeCommand?.command).toBe("run");
			expect(scheduler.activeCommand?.elapsedMs).toBeGreaterThanOrEqual(0);
			expect(scheduler.busy).toBe(true);
			expect(await scheduler.enqueue(async () => {}, 20, {})).toBe(true);
			expect(await scheduler.waitForActiveRequests(20)).toBe(false);
			expect(next).not.toHaveBeenCalled();
		} finally {
			operation.resolve({ ok: true, data: "done" });
			await second;
			await scheduler.waitForActiveRequests(1000);
		}
		expect(next).toHaveBeenCalledTimes(1);
		expect(scheduler.busy).toBe(false);
		expect(scheduler.activeCommand).toBeUndefined();
	});

	test("expires queued work without running it after the active request", async () => {
		const scheduler = new CommandScheduler(() => {});
		const release = Promise.withResolvers<void>();
		const first = scheduler.enqueue(() => release.promise);
		const expired = mock(async () => {});
		try {
			expect(await scheduler.enqueue(expired, 20)).toBe(false);
		} finally {
			release.resolve();
			await first;
		}
		expect(await scheduler.enqueue(async () => {})).toBe(true);
		expect(expired).not.toHaveBeenCalled();
	});

	test("releases rejected operations and failed replies for the next request", async () => {
		const scheduler = new CommandScheduler(() => {});
		await expect(
			scheduler.enqueue(async (execute) => {
				await execute("title", async () => {
					throw new Error("operation failed");
				});
			}),
		).rejects.toThrow("operation failed");
		await expect(
			scheduler.enqueue(async (execute) => {
				await execute("title", async () => ({
					ok: true,
					data: "done",
				}));
				throw new Error("reply failed");
			}),
		).rejects.toThrow("reply failed");
		expect(await scheduler.enqueue(async () => {})).toBe(true);
		await scheduler.waitForActiveRequests(1000);
		expect(scheduler.busy).toBe(false);
	});

	test("drains earlier lanes before an exclusive request and holds later work", async () => {
		const scheduler = new CommandScheduler(() => {});
		const lane = {};
		const releaseFirst = Promise.withResolvers<void>();
		const releaseExclusive = Promise.withResolvers<void>();
		const exclusiveStarted = Promise.withResolvers<void>();
		const order: string[] = [];
		const first = scheduler.enqueue(
			() => releaseFirst.promise,
			undefined,
			lane,
		);
		const sameLane = scheduler.enqueue(
			async () => {
				order.push("same lane");
			},
			undefined,
			lane,
		);
		const exclusive = scheduler.enqueue(async () => {
			order.push("exclusive");
			exclusiveStarted.resolve();
			await releaseExclusive.promise;
		});
		const otherLane = scheduler.enqueue(
			async () => {
				order.push("other lane");
			},
			undefined,
			{},
		);

		releaseFirst.resolve();
		await exclusiveStarted.promise;
		try {
			expect(order).toEqual(["same lane", "exclusive"]);
		} finally {
			releaseExclusive.resolve();
			await Promise.all([first, sameLane, exclusive, otherLane]);
		}
		expect(order).toEqual(["same lane", "exclusive", "other lane"]);
	});

	test("expires an exclusive request and unblocks idle lanes", async () => {
		const scheduler = new CommandScheduler(() => {});
		const release = Promise.withResolvers<void>();
		const first = scheduler.enqueue(() => release.promise, undefined, {});
		const exclusive = mock(async () => {});
		const expired = scheduler.enqueue(exclusive, 20);
		const otherLane = scheduler.enqueue(async () => {}, 1000, {});
		try {
			expect(await expired).toBe(false);
			expect(await otherLane).toBe(true);
			expect(exclusive).not.toHaveBeenCalled();
		} finally {
			release.resolve();
			await first;
		}
	});

	test("removes a disconnected exclusive request and unblocks another tab", async () => {
		const scheduler = new CommandScheduler(() => {});
		const release = Promise.withResolvers<void>();
		const first = scheduler.enqueue(() => release.promise, undefined, {});
		const connection = new AbortController();
		const exclusive = mock(async () => {});
		const abandoned = scheduler.enqueue(
			exclusive,
			undefined,
			undefined,
			connection.signal,
		);
		const otherTab = mock(async () => {});
		const other = scheduler.enqueue(otherTab, 1000, {});
		try {
			await Promise.resolve();
			expect(otherTab).not.toHaveBeenCalled();
			connection.abort();
			expect(await abandoned).toBe(false);
			expect(await other).toBe(true);
			expect(exclusive).not.toHaveBeenCalled();
		} finally {
			release.resolve();
			await first;
		}
	});

	test("tracks control work that runs during an exclusive request", async () => {
		const scheduler = new CommandScheduler(() => {});
		const release = Promise.withResolvers<void>();
		const exclusive = scheduler.enqueue(() => release.promise);
		const control = Promise.withResolvers<void>();
		const started = Promise.withResolvers<void>();
		const reply = scheduler.enqueue(
			async () => {
				started.resolve();
				await control.promise;
			},
			undefined,
			controlLane,
		);
		try {
			await started.promise;
			release.resolve();
			await exclusive;
			expect(await scheduler.waitForActiveRequests(20)).toBe(false);
		} finally {
			release.resolve();
			control.resolve();
			await reply;
		}
		expect(await scheduler.waitForActiveRequests(1000)).toBe(true);
	});

	test("cancels every active request and drops queued requests", async () => {
		const scheduler = new CommandScheduler(() => {});
		const releases = [
			Promise.withResolvers<Response>(),
			Promise.withResolvers<Response>(),
		];
		const started = [
			Promise.withResolvers<AbortSignal>(),
			Promise.withResolvers<AbortSignal>(),
		];
		const commands = releases.map((release, index) =>
			scheduler.enqueue(
				async (execute) => {
					await execute(String(index), ({ signal }) => {
						started[index].resolve(signal);
						return release.promise;
					});
				},
				undefined,
				{},
			),
		);
		const signals = await Promise.all(started.map(({ promise }) => promise));
		const pending = mock(async () => {});
		const queued = scheduler.enqueue(pending);
		try {
			expect(scheduler.activeCommand?.command).toBe("0");
			scheduler.cancelAll();
			expect(signals.every(({ aborted }) => aborted)).toBe(true);
			expect(await queued).toBe(false);
			releases[0].resolve({ ok: true });
			await commands[0];
			expect(scheduler.activeCommand?.command).toBe("1");
			expect(await scheduler.waitForActiveRequests(20)).toBe(false);
		} finally {
			for (const release of releases) release.resolve({ ok: true });
			await Promise.all(commands);
			await scheduler.waitForActiveRequests(1000);
		}
		expect(pending).not.toHaveBeenCalled();
		expect(scheduler.busy).toBe(false);
	});
});
