import type { CommandFailure, Response } from "../ipc/protocol.ts";
import { CommandTimeout, withTimeout } from "../runtime/timeout.ts";

type CommandExecution = {
	executionDeadline?: number;
	signal: AbortSignal;
};

export type ExecuteCommand = (
	command: string,
	run: (execution: CommandExecution) => Promise<Response>,
	timeout?: number,
) => Promise<Response>;

export const controlLane = Symbol("control lane");
export type CommandLane = object | typeof controlLane;

type PendingRequest = {
	lane?: CommandLane;
	run: (execute: ExecuteCommand) => Promise<void>;
	result: PromiseWithResolvers<boolean>;
	deadline?: number;
	timer?: ReturnType<typeof setTimeout>;
	unsubscribe?: () => void;
};

type RequestActivity = {
	cancellation: AbortController;
	operation?: { command: string; startedAt: number; settled: Promise<void> };
};
type ActiveRequest = { activity: RequestActivity; settled: Promise<void> };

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
	private readonly active = new Map<object | undefined, ActiveRequest>();
	private readonly controls = new Set<ActiveRequest>();

	constructor(private readonly onSettled: () => void) {}

	get busy(): boolean {
		return this.active.size > 0 || this.controls.size > 0;
	}

	private *activeRequests() {
		yield* this.active.values();
		yield* this.controls;
	}

	get activeCommand() {
		let oldest: RequestActivity["operation"];
		for (const { activity } of this.activeRequests()) {
			const { operation } = activity;
			if (operation && (!oldest || operation.startedAt < oldest.startedAt))
				oldest = operation;
		}
		if (!oldest) return undefined;
		const { command, startedAt } = oldest;
		return { command, elapsedMs: Math.floor(performance.now() - startedAt) };
	}

	cancelAll(): void {
		for (const request of this.pending) {
			this.dequeue(request);
			request.result.resolve(false);
		}
		for (const { activity } of this.activeRequests())
			activity.cancellation.abort();
	}

	async waitForActiveRequests(timeout: number): Promise<boolean> {
		if (!this.busy) return true;
		const settled = Array.from(
			this.activeRequests(),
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
		run: PendingRequest["run"],
		timeout?: number,
		lane?: CommandLane,
		closed?: AbortSignal,
	): Promise<boolean> {
		if (closed?.aborted) return Promise.resolve(false);
		const request: PendingRequest = {
			lane,
			run,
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
		if (lane === controlLane) {
			this.start(request);
		} else {
			this.pending.add(request);
			this.drainQueue();
		}
		return request.result.promise;
	}

	private dequeue(request: PendingRequest): void {
		this.pending.delete(request);
		clearTimeout(request.timer);
		request.unsubscribe?.();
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
			// An exclusive request waits for earlier lanes and blocks later work.
			if (request.lane === undefined) {
				if (this.active.size === 0) this.start(request);
				break;
			}
			if (request.lane !== controlLane && !this.active.has(request.lane))
				this.start(request);
		}
	}

	private start(request: PendingRequest): void {
		this.dequeue(request);
		const { lane } = request;
		const activity: RequestActivity = { cancellation: new AbortController() };
		const settled = Promise.resolve()
			.then(() =>
				request.run((command, run, timeout) =>
					this.execute(activity, command, run, timeout),
				),
			)
			.then(() => request.result.resolve(true), request.result.reject)
			// A timed-out request retains its lane through operation cleanup.
			.then(() => activity.operation?.settled)
			.finally(() => {
				if (lane === controlLane) this.controls.delete(active);
				else this.active.delete(lane);
				this.onSettled();
				this.drainQueue();
			});
		const active = { activity, settled };
		if (lane === controlLane) this.controls.add(active);
		else this.active.set(lane, active);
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
				return run({ executionDeadline, signal: cancellation.signal });
			});
			const release = () => {
				delete activity.operation;
			};
			activity.operation = {
				command,
				startedAt: performance.now(),
				settled: operation.then(release, release),
			};
			return operation;
		};
		if (timeout === undefined) return start();
		try {
			return await withTimeout(start, timeout);
		} catch (error) {
			if (!(error instanceof CommandTimeout)) throw error;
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
