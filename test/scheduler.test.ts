import { describe, expect, mock, test } from "bun:test";
import { CommandScheduler } from "../packages/core/src/daemon/scheduler.ts";
import type { Response } from "../packages/core/src/ipc/protocol.ts";

describe("command scheduler", () => {
	test("keeps a completed operation busy until its reply is sent", async () => {
		const settled = mock(() => {});
		const scheduler = new CommandScheduler(settled);
		const replying = Promise.withResolvers<void>();
		const sent = Promise.withResolvers<void>();
		const request = scheduler.enqueue(async () => {
			await scheduler.execute("title", async () => ({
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
			expect(await scheduler.waitForActiveRequest(20)).toBe(false);
		} finally {
			sent.resolve();
			await request;
			await scheduler.waitForActiveRequest(1000);
		}
		expect(scheduler.busy).toBe(false);
		expect(settled).toHaveBeenCalledTimes(1);
	});

	test("a timed-out operation owns the queue until it actually settles", async () => {
		const scheduler = new CommandScheduler(() => {});
		const operation = Promise.withResolvers<Response>();
		let response: Response | undefined;
		const aborted = mock(() => {});
		const first = scheduler.enqueue(async () => {
			response = await scheduler.execute(
				"run",
				({ signal }) => {
					signal.addEventListener("abort", aborted, { once: true });
					return operation.promise;
				},
				20,
			);
		});
		await first;
		expect(response).toMatchObject({ code: "COMMAND_OUTCOME_UNKNOWN" });
		const next = mock(async () => {});
		const second = scheduler.enqueue(next);
		try {
			expect(aborted).toHaveBeenCalledTimes(1);
			expect(scheduler.activeCommand?.command).toBe("run");
			expect(scheduler.activeCommand?.elapsedMs).toBeGreaterThanOrEqual(0);
			expect(scheduler.busy).toBe(true);
			expect(await scheduler.waitForActiveRequest(20)).toBe(false);
			expect(next).not.toHaveBeenCalled();
		} finally {
			operation.resolve({ ok: true, data: "done" });
			await second;
			await scheduler.waitForActiveRequest(1000);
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
			scheduler.enqueue(async () => {
				await scheduler.execute("title", async () => {
					throw new Error("operation failed");
				});
			}),
		).rejects.toThrow("operation failed");
		await expect(
			scheduler.enqueue(async () => {
				await scheduler.execute("title", async () => ({
					ok: true,
					data: "done",
				}));
				throw new Error("reply failed");
			}),
		).rejects.toThrow("reply failed");
		expect(await scheduler.enqueue(async () => {})).toBe(true);
		await scheduler.waitForActiveRequest(1000);
		expect(scheduler.busy).toBe(false);
	});
});
