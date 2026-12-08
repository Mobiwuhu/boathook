import type { CommandFailure, Response } from "../ipc/protocol.ts";
import { CommandTimeout, withTimeout } from "../runtime/timeout.ts";

export function notStarted(): CommandFailure {
	return {
		ok: false,
		code: "COMMAND_NOT_STARTED",
		error: "等待会话空闲超时，命令尚未执行。",
		exitCode: 3,
	};
}

export class CommandScheduler {
	private queue = Promise.resolve();
	private active?: Promise<void>;
	private runningRequest?: Promise<void>;

	constructor(private readonly onSettled: () => void) {}

	get busy(): boolean {
		return this.runningRequest !== undefined;
	}

	async waitForActiveRequest(timeout: number): Promise<boolean> {
		const request = this.runningRequest;
		if (!request) return true;
		try {
			await withTimeout(() => request, timeout);
			return true;
		} catch (error) {
			if (!(error instanceof CommandTimeout)) throw error;
			return false;
		}
	}

	enqueue(run: () => Promise<void>, timeout?: number): Promise<boolean> {
		const result = Promise.withResolvers<boolean>();
		const deadline =
			timeout === undefined ? undefined : performance.now() + timeout;
		const timer =
			timeout === undefined
				? undefined
				: setTimeout(() => result.resolve(false), timeout);
		this.queue = this.queue.then(async () => {
			if (timer) clearTimeout(timer);
			if (deadline !== undefined && performance.now() >= deadline) {
				result.resolve(false);
				return;
			}
			this.runningRequest = Promise.resolve()
				.then(run)
				.then(() => result.resolve(true), result.reject)
				// A timed-out request can still own an active operation.
				.then(() => this.active);
			try {
				await this.runningRequest;
			} finally {
				this.runningRequest = undefined;
				this.onSettled();
			}
		});
		return result.promise;
	}

	async execute(
		run: (deadline?: number) => Promise<Response>,
		timeout?: number,
	): Promise<Response> {
		const start = (deadline?: number) => {
			const operation = run(deadline);
			const release = () => {
				this.active = undefined;
			};
			this.active = operation.then(release, release);
			return operation;
		};
		if (timeout === undefined) return start();
		try {
			return await withTimeout(start, timeout);
		} catch (error) {
			if (!(error instanceof CommandTimeout)) throw error;
			return {
				ok: false,
				code: "COMMAND_OUTCOME_UNKNOWN",
				error: `命令已开始，等待结果超过 ${timeout} 毫秒。请先检查会话状态再决定是否重试。`,
				exitCode: 3,
			};
		}
	}
}
