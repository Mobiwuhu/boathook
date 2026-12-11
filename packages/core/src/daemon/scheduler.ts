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

type PendingRequest = {
	lane?: object;
	run: (execute: ExecuteCommand) => Promise<void>;
	result: PromiseWithResolvers<boolean>;
	deadline?: number;
	timer?: ReturnType<typeof setTimeout>;
};

type RequestActivity = {
	cancellation: AbortController;
	operation?: { command: string; startedAt: number; settled: Promise<void> };
};

export function notStarted(): CommandFailure {
	return {
		ok: false,
		code: "COMMAND_NOT_STARTED",
		error: "等待会话空闲超时，命令尚未执行。",
		exitCode: 3,
	};
}

export class CommandScheduler {
	private readonly pending = new Set<PendingRequest>();
	private readonly active = new Map<
		object | undefined,
		{ activity: RequestActivity; settled: Promise<void> }
	>();

	constructor(private readonly onSettled: () => void) {}

	get busy(): boolean {
		return this.active.size > 0;
	}

	get activeCommand() {
		let oldest: RequestActivity["operation"];
		for (const { activity } of this.active.values()) {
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
		for (const { activity } of this.active.values())
			activity.cancellation.abort();
	}

	async waitForActiveRequests(timeout: number): Promise<boolean> {
		if (!this.busy) return true;
		const settled = [...this.active.values()].map((request) => request.settled);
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
		lane?: object,
	): Promise<boolean> {
		const request: PendingRequest = {
			lane,
			run,
			result: Promise.withResolvers<boolean>(),
		};
		if (timeout !== undefined) {
			request.deadline = performance.now() + timeout;
			request.timer = setTimeout(() => {
				this.dequeue(request);
				request.result.resolve(false);
				this.drainQueue();
			}, timeout);
		}
		this.pending.add(request);
		this.drainQueue();
		return request.result.promise;
	}

	private dequeue(request: PendingRequest): void {
		this.pending.delete(request);
		clearTimeout(request.timer);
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
				if (!this.busy) this.start(request);
				break;
			}
			if (!this.active.has(request.lane)) this.start(request);
		}
	}

	private start(request: PendingRequest): void {
		this.dequeue(request);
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
				this.active.delete(request.lane);
				this.onSettled();
				this.drainQueue();
			});
		this.active.set(request.lane, { activity, settled });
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
