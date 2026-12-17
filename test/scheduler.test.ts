import { describe, expect, mock, test } from "bun:test";
import {
	CommandScheduler,
	type ExecuteCommand,
} from "../packages/core/src/daemon/scheduler.ts";
import type { Response } from "../packages/core/src/ipc/protocol.ts";

function onTab(tab: string, run: (execute: ExecuteCommand) => Promise<void>) {
	return { select: () => tab, bind: () => run };
}

describe("command scheduler", () => {
	test("an observation never waits for another busy tab and keeps a borrowed tab through read cleanup", async () => {
		const scheduler = new CommandScheduler(() => {});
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
		const readBusy = mock(async () => true);
		const pending = mock(async () => {});
		try {
			await scheduler.enqueue(
				onTab("source", async (execute) => {
					await execute("click", async ({ tryRead }) => {
						if (!tryRead) throw new Error("Missing follow-up admission");
						expect(tryRead("busy", readBusy)).toBeUndefined();
						expect(await tryRead("source", async () => true)).toBe(true);
						expect(tryRead("new", () => release.promise)).toBeDefined();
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
	test("keeps a completed operation busy until its reply is sent", async () => {
		const settled = mock(() => {});
		const scheduler = new CommandScheduler(settled);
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
		const lane = "same-tab";
		const operation = Promise.withResolvers<Response>();
		let response: Response | undefined;
		const aborted = mock(() => {});
		const first = scheduler.enqueue(
			onTab(lane, async (execute) => {
				response = await execute(
					"run",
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
			expect(scheduler.activeCommand?.command).toBe("run");
			expect(scheduler.activeCommand?.elapsedMs).toBeGreaterThanOrEqual(0);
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
		expect(scheduler.activeCommand).toBeUndefined();
	});

	test("expires queued work without running it after the active request", async () => {
		const scheduler = new CommandScheduler(() => {});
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
		const scheduler = new CommandScheduler(() => {});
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
		const scheduler = new CommandScheduler(() => {});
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

	test("expires an exclusive request and unblocks idle lanes", async () => {
		const scheduler = new CommandScheduler(() => {});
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
		const scheduler = new CommandScheduler(() => {});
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
		const scheduler = new CommandScheduler(() => {});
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
		const scheduler = new CommandScheduler(() => {});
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

test("after the grace period, a page is held through BOTH close and command settlement", async () => {
	const started = Promise.withResolvers<string>();
	const closed = Promise.withResolvers<void>();
	const command = Promise.withResolvers<Response>();
	const fail = mock(() => {});
	const q = new CommandScheduler(() => {}, {
		graceMs: 100,
		closePage: async (tab) => {
			started.resolve(tab);
			await closed.promise;
		},
		fail,
	});
	await q.enqueue(
		onTab("A", async (execute) => {
			await execute("eval", () => command.promise, 15);
		}),
	);
	expect(q.activeCommand).toMatchObject({ command: "eval", phase: "draining" });
	expect(await started.promise).toBe("A");
	expect(q.activeCommand?.phase).toBe("recovering");
	command.resolve({ ok: true });
	expect(
		await q.enqueue(
			onTab("B", async () => {}),
			50,
		),
	).toBe(true);
	expect(
		await q.enqueue(
			onTab("A", async () => {}),
			20,
		),
	).toBe(false);
	closed.resolve();
	expect(await q.waitForActiveRequests(200)).toBe(true);
	expect(fail).not.toHaveBeenCalled();
});

test("a stalled follow-up read remains visible and recovers the borrowed page only", async () => {
	const read = Promise.withResolvers<void>();
	const closePage = mock(async (_tab: string) => {
		read.resolve();
	});
	const q = new CommandScheduler(() => {}, {
		graceMs: 30,
		closePage,
		fail: () => {
			throw Error("unexpected escalation");
		},
	});
	await q.enqueue(
		onTab("A", async (execute) => {
			await execute("click", async ({ tryRead }) => {
				tryRead?.("B", () => read.promise);
				return { ok: true };
			});
		}),
	);
	expect(q.activeCommand).toMatchObject({
		command: "click",
		phase: "draining",
	});
	expect(await q.waitForActiveRequests(500)).toBe(true);
	expect(closePage.mock.calls).toEqual([["B"]]);
});

test("unconfirmed page closure escalates once and never frees the lane early", async () => {
	const blocked = Promise.withResolvers<Response>();
	const close = Promise.withResolvers<void>();
	const failed = Promise.withResolvers<void>();
	const fail = mock(() => failed.resolve());
	const q = new CommandScheduler(() => {}, {
		graceMs: 20,
		closePage: () => close.promise,
		fail,
	});
	await q.enqueue(
		onTab("A", async (execute) => {
			await execute("eval", () => blocked.promise, 10);
		}),
	);
	await failed.promise;
	expect(q.busy).toBe(true);
	expect(fail).toHaveBeenCalledTimes(1);
	blocked.resolve({ ok: true });
	close.resolve();
	expect(await q.waitForActiveRequests(200)).toBe(true);
});

test("a slow reply cannot close a page after its cancelled command has settled", async () => {
	const send = Promise.withResolvers<void>();
	const responding = Promise.withResolvers<void>();
	const closePage = mock(async () => {});
	const fail = mock(() => {});
	const q = new CommandScheduler(() => {}, { graceMs: 20, closePage, fail });
	const request = q.enqueue(
		onTab("A", async (execute) => {
			await execute(
				"eval",
				async ({ signal }) => {
					await new Promise<void>((resolve) =>
						signal.addEventListener("abort", () => resolve(), { once: true }),
					);
					return { ok: true };
				},
				10,
			);
			responding.resolve();
			await send.promise;
		}),
	);
	await responding.promise;
	await Bun.sleep(60);
	expect(q.busy).toBe(true);
	expect(closePage).not.toHaveBeenCalled();
	expect(fail).not.toHaveBeenCalled();
	send.resolve();
	await request;
	await q.waitForActiveRequests(100);
});

test("nested budgets publish the earliest live deadline and a timed-out step retains the session", async () => {
	const slow = Promise.withResolvers<Response>();
	const fast = Promise.withResolvers<Response>();
	let armed: number | undefined;
	const fail = mock(() => {});
	const q = new CommandScheduler(() => {}, {
		graceMs: 500,
		closePage: async () => {},
		fail,
		watch: (value) => {
			armed = value;
		},
	});
	const time = performance.now();
	await q.enqueue({
		run: async (execute) => {
			await execute(
				"flow",
				async ({ trackStep, draining }) => {
					trackStep?.(time + 1000, fast.promise);
					trackStep?.(time + 2000, slow.promise);
					expect(armed).toBe(time + 1000);
					fast.resolve({ ok: true });
					await fast.promise;
					expect(armed).toBe(time + 2000);
					draining?.();
					return { ok: false, error: "Step timed out" };
				},
				10_000,
			);
		},
	});
	expect(q.activeCommand?.phase).toBe("draining");
	expect(
		await q.enqueue(
			onTab("A", async () => {}),
			20,
		),
	).toBe(false);
	slow.resolve({ ok: true });
	expect(await q.waitForActiveRequests(200)).toBe(true);
	expect(armed).toBeUndefined();
	expect(fail).not.toHaveBeenCalled();
});
