import { expect, mock, test } from "bun:test";
import { CommandScheduler } from "../packages/core/src/daemon/scheduler.ts";
import {
	CommandSupervisor,
	type ExecuteCommand,
} from "../packages/core/src/daemon/supervisor.ts";
import type { Response } from "../packages/core/src/ipc/protocol.ts";
import {
	childOperation,
	Operation,
} from "../packages/core/src/runtime/operation.ts";
import {
	CommandTimeout,
	SessionStop,
	waitForResult,
} from "../packages/core/src/runtime/timeout.ts";

const gate = () => Promise.withResolvers<void>();
function fixture() {
	const watch = mock((_deadline?: number) => {});
	const supervisor = new CommandSupervisor(watch);
	const queue = new CommandScheduler(supervisor.start, () => {});
	const run = (
		invoke: (execute: ExecuteCommand) => Promise<void>,
		tab?: string,
	) =>
		queue.enqueue(
			tab ? { select: () => tab, bind: () => invoke } : { run: invoke },
		);
	return { queue, run, supervisor, watch };
}

test.each([
	"exclusive",
	"pinned",
	"child",
])("deadlines abandon a missing reply and await only owned cleanup (%s)", async (mode) => {
	const { run, queue, watch, supervisor } = fixture();
	const remote = gate(),
		cleaned = gate(),
		cleaning = gate();
	async function read(signal: AbortSignal): Promise<Response> {
		try {
			await waitForResult(signal, remote.promise);
			return { ok: true, data: "complete" };
		} finally {
			cleaning.resolve();
			await cleaned.promise;
		}
	}
	try {
		await run(
			async (execute) => {
				const response = await execute(
					"read",
					async ({ signal }) => {
						if (mode !== "child") return read(signal);
						const child = childOperation(signal, 15, read);
						await expect(child.result).rejects.toBeInstanceOf(CommandTimeout);
						return { ok: true, data: "complete" };
					},
					mode === "child" ? undefined : 15,
				);
				expect(response).toMatchObject(
					mode === "child" ? { ok: true } : { code: "COMMAND_OUTCOME_UNKNOWN" },
				);
			},
			mode === "pinned" ? "A" : undefined,
		);
		await cleaning.promise;
		expect(supervisor.activeCommand?.phase).toBe("draining");
		expect(watch.mock.calls.at(-1)?.[0]).toBeUndefined();
		if (mode === "pinned") expect(await run(async () => {}, "B")).toBe(true);
		expect(
			await queue.enqueue({ select: () => "A", bind: () => async () => {} }, 5),
		).toBe(false);
	} finally {
		cleaned.resolve();
	}
	expect(await queue.waitForActiveRequests(500)).toBe(true);
	expect(await run(async () => {}, "A")).toBe(true);
	remote.reject(new Error("late driver error"));
	await Bun.sleep(0);
	expect(supervisor.activeCommand).toBeUndefined();
});

test("a borrowed read can time out independently of its sibling and parent", async () => {
	const { run, queue, watch } = fixture();
	const peer = gate();
	await run(async (execute) => {
		const response = await execute(
			"click",
			async ({ signal, tryRead }) => {
				let sibling: AbortSignal | undefined;
				const other = childOperation(signal, 5000, async (s) => {
					sibling = s;
					await peer.promise;
				});
				const deadline = watch.mock.calls.at(-1)?.[0];
				const read = tryRead?.("B", () =>
					childOperation(signal, 15, (s) => waitForResult(s, gate().promise)),
				);
				expect(watch.mock.calls.at(-1)?.[0]).toBeLessThan(deadline ?? 0);
				await expect(read).rejects.toBeInstanceOf(CommandTimeout);
				await Bun.sleep(0);
				expect(watch.mock.calls.at(-1)?.[0]).toBe(deadline);
				expect(sibling?.aborted).toBe(false);
				expect(signal.aborted).toBe(false);
				peer.resolve();
				await other.settled;
				return { ok: true, data: "complete" };
			},
			10000,
		);
		expect(response.ok).toBe(true);
	}, "A");
	expect(await queue.waitForActiveRequests(500)).toBe(true);
	expect(watch.mock.calls.at(-1)?.[0]).toBeUndefined();
});

test("the parent deadline still covers children after an early receipt", async () => {
	const { run, queue, watch } = fixture();
	const cancelled = mock(() => {});
	await run(async (execute) => {
		await execute(
			"parent",
			async ({ signal }) => {
				const child = childOperation(signal, undefined, async (s) => {
					s.addEventListener("abort", cancelled);
					await waitForResult(s, gate().promise);
				});
				void child.result.catch(() => {});
				return { ok: true, data: "complete" };
			},
			30,
		);
	});
	expect(queue.busy).toBe(true);
	expect(watch.mock.calls.at(-1)?.[0]).toBeDefined();
	expect(await queue.waitForActiveRequests(500)).toBe(true);
	expect(cancelled).toHaveBeenCalledTimes(1);
	expect(watch.mock.calls.at(-1)?.[0]).toBeUndefined();
});

test("a timed-out remote call cannot rearm the watchdog while sending a response", async () => {
	const { queue, run, watch } = fixture();
	const sending = gate(),
		sent = gate();
	const reply = run(async (execute) => {
		await execute(
			"first",
			async () => {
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
		expect(watch.mock.calls.at(-1)?.[0]).toBeUndefined();
	} finally {
		sent.resolve();
		await reply;
	}
});

test("explicit stop drains work within the shutdown budget", async () => {
	const operation = new Operation();
	const external = gate();
	const work = operation.start(undefined, undefined, (s) =>
		waitForResult(s, external.promise),
	);
	const finished = mock(() => {});
	void work.settled.then(finished);
	operation.cancel(new SessionStop());
	await Bun.sleep(0);
	expect(finished).not.toHaveBeenCalled();
	external.resolve();
	await work.result;
	await work.settled;
	expect(finished).toHaveBeenCalledTimes(1);
});
