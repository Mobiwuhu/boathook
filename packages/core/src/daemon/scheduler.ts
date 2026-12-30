import { AsyncLocalStorage } from "node:async_hooks";
import type { Work } from "../runtime/operation.ts";
import { CommandTimeout, withTimeout } from "../runtime/timeout.ts";

export type Reservation = {
	readonly tab?: string;
	tryBorrow: <T>(tab: string, start: () => Work<T>) => Promise<T> | undefined;
};

type ActiveRequest = {
	resources: Reservation;
	settled: Promise<void>;
};

export type Scheduled<Run> =
	| { run: Run; check?: (isBusy: (tab: string) => boolean) => void }
	| { select: () => string; bind: (tabId: string) => Run };

type PendingRequest<Run> = {
	work: Scheduled<Run>;
	command?: string;
	enqueuedAt: number;
	scope: ReturnType<typeof AsyncLocalStorage.snapshot>;
	result: PromiseWithResolvers<boolean>;
	deadline?: number;
	timer?: ReturnType<typeof setTimeout>;
	unsubscribe?: () => void;
};

export class CommandScheduler<Run> {
	private readonly pending = new Set<PendingRequest<Run>>();
	private readonly active = new Map<string | undefined, ActiveRequest>();
	private readonly borrowed = new Set<string>();
	private readonly isBusy = (tab: string) =>
		this.active.has(tab) || this.borrowed.has(tab);
	constructor(
		private readonly startWork: (
			run: Run,
			resources: Reservation,
		) => Work<void>,
		private readonly onSettled: () => void,
	) {}
	get busy() {
		return this.active.size > 0;
	}

	get queued() {
		const count = this.pending.size;
		// Reading diagnostics must never resolve a selector or bind a page.
		for (const request of this.pending) {
			if (!("run" in request.work) || !request.command) continue;
			return {
				count,
				barrier: {
					command: request.command,
					elapsedMs: Math.floor(performance.now() - request.enqueuedAt),
					waitingFor: [...this.active.keys()].filter((id) => id !== undefined),
				},
			};
		}
		return { count };
	}
	cancelPending(): void {
		for (const request of this.pending) {
			this.dequeue(request);
			request.result.resolve(false);
		}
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
		work: Scheduled<Run>,
		timeout?: number,
		closed?: AbortSignal,
		command?: string,
	): Promise<boolean> {
		if (closed?.aborted) return Promise.resolve(false);
		const request: PendingRequest<Run> = {
			work,
			command,
			enqueuedAt: performance.now(),
			scope: AsyncLocalStorage.snapshot(),
			result: Promise.withResolvers<boolean>(),
		};
		const remove = () => {
			this.dequeue(request);
			request.result.resolve(false);
			this.drainQueue();
		};
		if (timeout !== undefined) {
			request.deadline = request.enqueuedAt + timeout;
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

	private dequeue(request: PendingRequest<Run>): void {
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
			const { work } = request;
			try {
				if ("run" in work) {
					// Only a valid barrier can block later selectors. Earlier page
					// work may have changed its preconditions since the last pass.
					if (!this.busy) this.start(request, work.run);
					else if (work.check) request.scope(work.check, this.isBusy);
					break;
				}
				const tab = request.scope(work.select);
				if (!this.isBusy(tab))
					this.start(request, request.scope(work.bind, tab), tab);
			} catch (error) {
				this.dequeue(request);
				request.result.reject(error);
			}
		}
	}

	private start(request: PendingRequest<Run>, run: Run, tab?: string) {
		this.dequeue(request);
		const resources: Reservation = {
			tab,
			tryBorrow: (id, start) => this.tryBorrow(resources, id, start),
		};
		// Publish the reservation before invoking any user code, even on reentry.
		const work = Promise.resolve().then(() =>
			request.scope(this.startWork, run, resources),
		);
		const settled = work
			.then(
				(task) => task.settled,
				() => {},
			)
			.finally(() => {
				this.active.delete(tab);
				this.onSettled();
				this.drainQueue();
			});
		this.active.set(tab, { resources, settled });
		void work
			.then((task) => task.result)
			.then(() => request.result.resolve(true), request.result.reject);
	}

	private tryBorrow<T>(
		resources: Reservation,
		tab: string,
		start: () => Work<T>,
	) {
		const owner = this.active.get(tab);
		if (
			this.active.get(resources.tab)?.resources !== resources ||
			(owner && owner.resources !== resources) ||
			this.borrowed.has(tab)
		)
			return;
		this.borrowed.add(tab);
		const release = () => {
			this.borrowed.delete(tab);
			this.drainQueue();
		};
		try {
			const work = start();
			void work.settled.then(release, release);
			return work.result;
		} catch (error) {
			release();
			throw error;
		}
	}
}
