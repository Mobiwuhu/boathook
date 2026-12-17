import type { CommandFailure, Response } from "../ipc/protocol.ts";
import { CommandTimeout, withTimeout } from "../runtime/timeout.ts";

export const drainGraceMs = 3000;

export type CommandExecution = {
	executionDeadline?: number;
	signal: AbortSignal;
	// A follow-up may borrow an idle tab, but never waits while owning another.
	settleReads?: () => Promise<unknown>;
	draining?: () => void;
	trackStep?: (deadline: number, task: Promise<Response>) => void;
	tryRead?: <T>(tab: string, read: () => Promise<T>) => Promise<T> | undefined;
};

export type ExecuteCommand = (
	command: string,
	run: (execution: CommandExecution) => Promise<Response>,
	timeout?: number,
) => Promise<Response>;

export type Scheduled<Run> =
	| { run: Run }
	| { select: () => string; bind: (tabId: string) => Run };

type RunRequest = (execute: ExecuteCommand) => Promise<void>;

type PendingRequest = {
	work: Scheduled<RunRequest>;
	result: PromiseWithResolvers<boolean>;
	deadline?: number;
	timer?: ReturnType<typeof setTimeout>;
	unsubscribe?: () => void;
};

type RequestActivity = {
	cancellation: AbortController;
	tab?: string;
	reads: Map<string, Promise<void>>;
	steps: Map<Promise<void>, number>;
	deadline?: number;
	phase: "running" | "draining" | "recovering";
	timer?: ReturnType<typeof setTimeout>;
	closing?: Promise<void>;
	operation?: { command: string; startedAt: number; settled: Promise<void> };
};
type Recovery = {
	graceMs: number;
	closePage: (tab: string) => Promise<void>;
	fail: () => void;
	watch?: (deadline: number | undefined) => void;
};
type ActiveRequest = { activity: RequestActivity; settled: Promise<void> };

// A follow-up observation may own a different page than its source action.
// Ambiguous ownership must never pick an arbitrary page for recovery.
function targetOf(activity: RequestActivity) {
	if (!activity.reads.size) return activity.tab;
	if (activity.reads.size === 1 && !activity.steps.size)
		return activity.reads.keys().next().value;
	return undefined;
}

export function notStarted(): CommandFailure {
	return {
		ok: false,
		code: "COMMAND_NOT_STARTED",
		error: "等待命令开始超时，操作尚未执行。",
		exitCode: 3,
	};
}

export class CommandScheduler {
	private readonly pending = new Set<PendingRequest>();
	private readonly active = new Map<string | undefined, ActiveRequest>();
	private readonly reading = new Set<string>();

	constructor(
		private readonly onSettled: () => void,
		private readonly recovery?: Recovery,
	) {}

	get busy(): boolean {
		return this.active.size > 0;
	}

	get activeCommand() {
		// Map iteration is admission order. Prefer a stalled request when a
		// healthy tab was admitted earlier and is still running in parallel.
		let current: RequestActivity | undefined;
		for (const { activity } of this.active.values()) {
			if (!activity.operation) continue;
			current ??= activity;
			if (activity.phase !== "running") {
				current = activity;
				break;
			}
		}
		if (!current?.operation) return undefined;
		const { command, startedAt } = current.operation;
		return {
			command,
			phase: current.phase,
			tabId: targetOf(current),
			elapsedMs: Math.floor(performance.now() - startedAt),
		};
	}

	private publishDeadline() {
		if (!this.recovery?.watch) return;
		let earliest = Infinity;
		for (const { activity } of this.active.values())
			earliest = Math.min(
				earliest,
				activity.deadline ?? Infinity,
				...activity.steps.values(),
			);
		this.recovery.watch(earliest === Infinity ? undefined : earliest);
	}

	// The recovery path never queues behind the operation it must interrupt.
	// Keep the reservation until both the old work and the close have settled.
	private drain(activity: RequestActivity) {
		if (activity.phase !== "running") return;
		activity.phase = "draining";
		const recovery = this.recovery;
		if (!recovery) return;
		const { graceMs, fail, closePage } = recovery;
		activity.deadline = Math.min(
			activity.deadline ?? Infinity,
			performance.now(),
		);
		this.publishDeadline();
		activity.timer = setTimeout(() => {
			activity.phase = "recovering";
			activity.cancellation.abort();
			const id = targetOf(activity);
			if (!id) return fail();
			activity.timer = setTimeout(fail, graceMs);
			activity.closing = closePage(id).catch(() => {
				clearTimeout(activity.timer);
				fail();
			});
		}, graceMs);
	}

	cancelAll(): void {
		for (const request of this.pending) {
			this.dequeue(request);
			request.result.resolve(false);
		}
		for (const { activity } of this.active.values())
			activity.cancellation.abort();
	}

	async waitForActiveRequests(timeout: number): Promise<boolean> {
		if (!this.busy) return true;
		const settled = Array.from(
			this.active.values(),
			(request) => request.settled,
		);
		try {
			await withTimeout(() => Promise.all(settled), timeout);
			return true;
		} catch (error) {
			if (!(error instanceof CommandTimeout)) throw error;
			return false;
		}
	}

	enqueue(
		work: Scheduled<RunRequest>,
		timeout?: number,
		closed?: AbortSignal,
	): Promise<boolean> {
		if (closed?.aborted) return Promise.resolve(false);
		const request: PendingRequest = {
			work,
			result: Promise.withResolvers<boolean>(),
		};
		const remove = () => {
			this.dequeue(request);
			request.result.resolve(false);
			this.drainQueue();
		};
		if (timeout !== undefined) {
			request.deadline = performance.now() + timeout;
			request.timer = setTimeout(remove, timeout);
		}
		if (closed) {
			closed.addEventListener("abort", remove, { once: true });
			request.unsubscribe = () => closed.removeEventListener("abort", remove);
		}
		this.pending.add(request);
		this.drainQueue();
		return request.result.promise;
	}

	private dequeue(request: PendingRequest): void {
		this.pending.delete(request);
		clearTimeout(request.timer);
		request.unsubscribe?.();
	}

	targetsChanged(): void {
		this.drainQueue();
	}

	private drainQueue(): void {
		if (this.active.has(undefined)) return;
		for (const request of this.pending) {
			if (
				request.deadline !== undefined &&
				performance.now() >= request.deadline
			) {
				this.dequeue(request);
				request.result.resolve(false);
				continue;
			}
			// An exclusive request also blocks selector resolution for later work.
			const { work } = request;
			if ("run" in work) {
				if (this.active.size === 0) this.start(request, work.run);
				break;
			}
			try {
				const tab = work.select();
				if (!this.active.has(tab) && !this.reading.has(tab))
					this.start(request, work.bind(tab), tab);
			} catch (error) {
				this.dequeue(request);
				request.result.reject(error);
			}
		}
	}

	private start(request: PendingRequest, run: RunRequest, tab?: string): void {
		this.dequeue(request);
		const activity: RequestActivity = {
			cancellation: new AbortController(),
			tab,
			phase: "running",
			reads: new Map(),
			steps: new Map(),
		};
		const settled = Promise.resolve()
			.then(() =>
				run((command, run, timeout) =>
					this.execute(activity, command, run, timeout),
				),
			)
			.then(() => {
				if (activity.phase !== "running") request.result.resolve(true);
			}, request.result.reject)
			// A timed-out request retains its lane through operation cleanup.
			.then(() => activity.operation?.settled)
			.finally(() => {
				clearTimeout(activity.timer);
				this.active.delete(tab);
				request.result.resolve(true);
				this.publishDeadline();
				this.onSettled();
				this.drainQueue();
			});
		this.active.set(tab, { activity, settled });
	}

	private tryRead<T>(
		activity: RequestActivity,
		tab: string,
		read: () => Promise<T>,
	) {
		const owner = this.active.get(tab);
		if ((owner && owner.activity !== activity) || this.reading.has(tab)) return;
		this.reading.add(tab);
		const result = Promise.resolve().then(read);
		const release = async () => {
			if (activity.closing) await activity.closing;
			activity.reads.delete(tab);
			this.reading.delete(tab);
			this.drainQueue();
		};
		const settled = result.then(release, release);
		activity.reads.set(tab, settled);
		return result;
	}

	private async execute(
		activity: RequestActivity,
		command: string,
		run: (execution: CommandExecution) => Promise<Response>,
		timeout?: number,
	): Promise<Response> {
		const { cancellation } = activity;
		const start = (executionDeadline?: number) => {
			const operation = Promise.resolve().then(() => {
				cancellation.signal.throwIfAborted();
				return run({
					executionDeadline,
					signal: cancellation.signal,
					tryRead: (tab, read) => this.tryRead(activity, tab, read),
					draining: () => this.drain(activity),
					trackStep: (deadline, task) => {
						// Parallel roles can have different budgets. The actual step, not
						// its timeout receipt, owns this reservation until cleanup finishes.
						const done = () => {
							activity.steps.delete(settled);
							this.publishDeadline();
						};
						const settled = task.then(done, done);
						activity.steps.set(settled, deadline);
						this.publishDeadline();
					},
					settleReads: async () => {
						if (!activity.reads.size) return;
						const observing = activity.phase === "running";
						this.drain(activity);
						await Promise.all(activity.reads.values());
						// A short observation cleanup must not time out the next Flow step.
						if (
							observing &&
							!cancellation.signal.aborted &&
							activity.phase === "draining"
						) {
							clearTimeout(activity.timer);
							activity.phase = "running";
							activity.deadline = executionDeadline;
							this.publishDeadline();
						}
					},
				});
			});
			const release = async () => {
				if (activity.steps.size) await Promise.all(activity.steps.keys());
				if (activity.reads.size) {
					this.drain(activity);
					await Promise.all(activity.reads.values());
				}
				if (activity.closing) await activity.closing;
				// The client may still be receiving the response. Slow socket writes
				// must never trigger recovery of an already settled browser action.
				clearTimeout(activity.timer);
				activity.deadline = undefined;
				this.publishDeadline();
			};
			activity.operation = {
				command,
				startedAt: performance.now(),
				settled: operation.then(release, release),
			};
			activity.deadline = executionDeadline;
			this.publishDeadline();
			return operation;
		};
		if (timeout === undefined) return start();
		try {
			return await withTimeout(start, timeout);
		} catch (error) {
			if (!(error instanceof CommandTimeout)) throw error;
			this.drain(activity);
			cancellation.abort(error);
			return {
				ok: false,
				code: "COMMAND_OUTCOME_UNKNOWN",
				error: `命令已开始，等待结果超过 ${timeout} 毫秒。请先检查会话状态再决定是否重试。`,
				exitCode: 3,
			};
		}
	}
}
