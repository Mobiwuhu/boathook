import { describe, expect, mock, test } from "bun:test";
import { CommandScheduler } from "../packages/core/src/daemon/scheduler.ts";
import {
	CommandSupervisor,
	type ExecuteCommand,
} from "../packages/core/src/daemon/supervisor.ts";
import type { Response } from "../packages/core/src/ipc/protocol.ts";
import { childOperation } from "../packages/core/src/runtime/operation.ts";

function onTab(tab: string, run: (execute: ExecuteCommand) => Promise<void>) {
	return { select: () => tab, bind: () => run };
}

function createQueue() {
	return new CommandScheduler(new CommandSupervisor().start, () => {});
}

describe("command scheduler", () => {
	test("an observation never waits for another busy tab and keeps a borrowed tab through read cleanup", async () => {
		const scheduler = createQueue();
		const release = Promise.withResolvers<void>();
		const busy = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		const occupied = scheduler.enqueue(
			onTab("busy", async () => {
				entered.resolve();
				await busy.promise;
			}),
		);
		await entered.promise;
		const readBusy = mock(() => {
			throw new Error("occupied");
		});
		const pending = mock(async () => {});
		try {
			await scheduler.enqueue(
				onTab("source", async (execute) => {
					await execute("click", async ({ tryRead, signal }) => {
						if (!tryRead) throw new Error("Missing follow-up admission");
						expect(tryRead("busy", readBusy)).toBeUndefined();
						expect(
							await tryRead("source", () =>
								childOperation(signal, undefined, async () => true),
							),
						).toBe(true);
						expect(
							tryRead("new", () =>
								childOperation(signal, undefined, () => release.promise),
							),
						).toBeDefined();
						expect(tryRead("new", readBusy)).toBeUndefined();
						return { ok: true, data: "observation timed out" };
					});
				}),
			);
			expect(readBusy).not.toHaveBeenCalled();
			expect(await scheduler.enqueue(onTab("new", pending), 25)).toBe(false);
			expect(pending).not.toHaveBeenCalled();
			expect(
				await scheduler.enqueue(
					onTab("unrelated", async () => {}),
					500,
				),
			).toBe(true);
		} finally {
			release.resolve();
			busy.resolve();
			await occupied;
		}
		expect(await scheduler.enqueue(onTab("new", pending), 500)).toBe(true);
		expect(pending).toHaveBeenCalledTimes(1);
	});
	test("releases a settled operation while its reply is still being sent", async () => {
		const settled = mock(() => {});
		const scheduler = new CommandScheduler(
			new CommandSupervisor().start,
			settled,
		);
		const replying = Promise.withResolvers<void>();
		const sent = Promise.withResolvers<void>();
		const request = scheduler.enqueue({
			async run(execute) {
				await execute("title", async () => ({
					ok: true,
					data: "done",
				}));
				replying.resolve();
				await sent.promise;
			},
		});
		await replying.promise;
		try {
			expect(await scheduler.waitForActiveRequests(200)).toBe(true);
			expect(settled).toHaveBeenCalledTimes(1);
			expect(scheduler.busy).toBe(false);
		} finally {
			sent.resolve();
			await request;
			await scheduler.waitForActiveRequests(1000);
		}
		expect(scheduler.busy).toBe(false);
		expect(settled).toHaveBeenCalledTimes(1);
	});

	test("a timed-out operation owns the queue until it actually settles", async () => {
		const supervisor = new CommandSupervisor();
		const scheduler = new CommandScheduler(supervisor.start, () => {});
		const lane = "same-tab";
		const operation = Promise.withResolvers<Response>();
		let response: Response | undefined;
		const aborted = mock(() => {});
		const first = scheduler.enqueue(
			onTab(lane, async (execute) => {
				response = await execute(
					"run-code",
					({ signal }) => {
						signal.addEventListener("abort", aborted, { once: true });
						return operation.promise;
					},
					20,
				);
			}),
		);
		await first;
		expect(response).toMatchObject({ code: "COMMAND_OUTCOME_UNKNOWN" });
		const next = mock(async () => {});
		const second = scheduler.enqueue(onTab(lane, next));
		try {
			expect(aborted).toHaveBeenCalledTimes(1);
			expect(supervisor.activeCommand?.command).toBe("run-code");
			expect(supervisor.activeCommand?.elapsedMs).toBeGreaterThanOrEqual(0);
			expect(scheduler.busy).toBe(true);
			expect(
				await scheduler.enqueue(
					onTab(crypto.randomUUID(), async () => {}),
					20,
				),
			).toBe(true);
			expect(await scheduler.waitForActiveRequests(20)).toBe(false);
			expect(next).not.toHaveBeenCalled();
		} finally {
			operation.resolve({ ok: true, data: "done" });
			await second;
			await scheduler.waitForActiveRequests(1000);
		}
		expect(next).toHaveBeenCalledTimes(1);
		expect(scheduler.busy).toBe(false);
		expect(supervisor.activeCommand).toBeUndefined();
	});

	test("expires queued work without running it after the active request", async () => {
		const scheduler = createQueue();
		const release = Promise.withResolvers<void>();
		const first = scheduler.enqueue({ run: () => release.promise });
		const expired = mock(async () => {});
		try {
			expect(await scheduler.enqueue({ run: expired }, 20)).toBe(false);
		} finally {
			release.resolve();
			await first;
		}
		expect(await scheduler.enqueue({ async run() {} })).toBe(true);
		expect(expired).not.toHaveBeenCalled();
	});

	test("releases rejected operations and failed replies for the next request", async () => {
		const scheduler = createQueue();
		await expect(
			scheduler.enqueue({
				async run(execute) {
					await execute("title", async () => {
						throw new Error("operation failed");
					});
				},
			}),
		).rejects.toThrow("operation failed");
		await expect(
			scheduler.enqueue({
				async run(execute) {
					await execute("title", async () => ({
						ok: true,
						data: "done",
					}));
					throw new Error("reply failed");
				},
			}),
		).rejects.toThrow("reply failed");
		expect(await scheduler.enqueue({ async run() {} })).toBe(true);
		await scheduler.waitForActiveRequests(1000);
		expect(scheduler.busy).toBe(false);
	});

	test("drains earlier lanes before an exclusive request and holds later work", async () => {
		const scheduler = createQueue();
		const lane = "same-tab";
		const releaseFirst = Promise.withResolvers<void>();
		const releaseExclusive = Promise.withResolvers<void>();
		const exclusiveStarted = Promise.withResolvers<void>();
		const order: string[] = [];
		const first = scheduler.enqueue(onTab(lane, () => releaseFirst.promise));
		const sameLane = scheduler.enqueue(
			onTab(lane, async () => {
				order.push("same lane");
			}),
		);
		const exclusive = scheduler.enqueue({
			async run() {
				order.push("exclusive");
				exclusiveStarted.resolve();
				await releaseExclusive.promise;
			},
		});
		const otherLane = scheduler.enqueue(
			onTab(crypto.randomUUID(), async () => {
				order.push("other lane");
			}),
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

	test.each([
		"before",
		"after",
	])("a peer needs the release queued %s an exclusive request", async (position) => {
		const scheduler = createQueue();
		const release = Promise.withResolvers<void>();
		const peer = scheduler.enqueue(onTab("B", () => release.promise));
		const order: string[] = [];
		let held = false;
		const down = scheduler.enqueue(
			onTab("A", async () => {
				held = true;
			}),
		);
		const enqueueRelease = () =>
			scheduler.enqueue(
				onTab("A", async () => {
					order.push("release");
					held = false;
					release.resolve();
				}),
			);
		const earlier = position === "before" ? enqueueRelease() : undefined;
		const conflict = new Error("conflict");
		const exclusive = scheduler.enqueue(
			{
				check(isBusy) {
					if (held && !isBusy("A")) throw conflict;
				},
				async run() {
					order.push("exclusive");
				},
			},
			500,
			undefined,
			"exclusive",
		);
		const up = earlier ?? enqueueRelease();
		const next = scheduler.enqueue({
			async run() {
				order.push("next");
			},
		});
		const follower = scheduler.enqueue(
			onTab("C", async () => {
				order.push("follower");
			}),
		);
		try {
			expect(scheduler.queued).toMatchObject({
				count: 4,
				barrier: { command: "exclusive" },
			});
			if (earlier) expect(await exclusive).toBe(true);
			else await expect(exclusive).rejects.toBe(conflict);
			await Promise.all([down, up, peer, next, follower]);
			expect(order).toEqual(
				earlier
					? ["release", "exclusive", "next", "follower"]
					: ["release", "next", "follower"],
			);
			expect(held).toBe(false);
			expect(scheduler.queued).toEqual({ count: 0 });
		} finally {
			release.resolve();
		}
	});

	test("expires an exclusive request and unblocks idle lanes", async () => {
		const scheduler = createQueue();
		const release = Promise.withResolvers<void>();
		const first = scheduler.enqueue(
			onTab(crypto.randomUUID(), () => release.promise),
		);
		const exclusive = mock(async () => {});
		const expired = scheduler.enqueue({ run: exclusive }, 20);
		const otherLane = scheduler.enqueue(
			onTab(crypto.randomUUID(), async () => {}),
			1000,
		);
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
		const scheduler = createQueue();
		const release = Promise.withResolvers<void>();
		const first = scheduler.enqueue(
			onTab(crypto.randomUUID(), () => release.promise),
		);
		const connection = new AbortController();
		const exclusive = mock(async () => {});
		const abandoned = scheduler.enqueue(
			{ run: exclusive },
			undefined,
			connection.signal,
		);
		const otherTab = mock(async () => {});
		const other = scheduler.enqueue(onTab(crypto.randomUUID(), otherTab), 1000);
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

	test("defers tab binding behind an exclusive request", async () => {
		const scheduler = createQueue();
		const release = Promise.withResolvers<void>();
		const exclusive = scheduler.enqueue({ run: () => release.promise });
		const select = mock(() => "tab");
		const bind = mock(() => async () => {});
		const expired = scheduler.enqueue({ select, bind }, 20);
		const queued = scheduler.enqueue({ select, bind });
		try {
			expect(await expired).toBe(false);
			expect(select).not.toHaveBeenCalled();
			expect(bind).not.toHaveBeenCalled();
		} finally {
			release.resolve();
			await Promise.all([exclusive, queued]);
		}
		expect(bind).toHaveBeenCalledTimes(1);
	});

	test("binds implicit work to the current tab when it can be admitted", async () => {
		const scheduler = createQueue();
		const release = Promise.withResolvers<void>();
		const first = scheduler.enqueue(onTab("A", () => release.promise));
		let current = "A";
		const bind = mock(() => async () => {});
		const next = scheduler.enqueue({ select: () => current, bind });
		try {
			expect(bind).not.toHaveBeenCalled();
			current = "B";
			scheduler.targetsChanged();
			expect(await next).toBe(true);
			expect(bind).toHaveBeenCalledWith("B");
		} finally {
			release.resolve();
			await first;
		}
	});

	test("cancels every active request and drops queued requests", async () => {
		const supervisor = new CommandSupervisor();
		const scheduler = new CommandScheduler(supervisor.start, () => {});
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
				onTab(crypto.randomUUID(), async (execute) => {
					await execute(String(index), ({ signal }) => {
						started[index].resolve(signal);
						return release.promise;
					});
				}),
			),
		);
		const signals = await Promise.all(started.map(({ promise }) => promise));
		const pending = mock(async () => {});
		const queued = scheduler.enqueue({ run: pending });
		try {
			expect(supervisor.activeCommand?.command).toBe("0");
			scheduler.cancelPending();
			supervisor.cancelAll();
			expect(signals.every(({ aborted }) => aborted)).toBe(true);
			expect(await queued).toBe(false);
			releases[0].resolve({ ok: true });
			await commands[0];
			expect(supervisor.activeCommand?.command).toBe("1");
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

test("admission accepts work with no command or browser runtime", async () => {
	const gate = Promise.withResolvers<void>();
	const scheduler = new CommandScheduler(
		(run: () => Promise<void>) => ({
			result: Promise.resolve(),
			settled: run(),
		}),
		() => {},
	);
	const submit = (id: string, run: () => Promise<void>) =>
		scheduler.enqueue({ select: () => id, bind: () => run }, 25);
	const peer = mock(async () => {});
	try {
		expect(await submit("a", () => gate.promise)).toBe(true);
		expect(await submit("b", peer)).toBe(true);
		expect(await submit("a", peer)).toBe(false);
		expect(peer).toHaveBeenCalledTimes(1);
	} finally {
		gate.resolve();
		await scheduler.waitForActiveRequests(500);
	}
	expect(await submit("a", peer)).toBe(true);
});
