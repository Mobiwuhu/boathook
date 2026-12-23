import { AsyncLocalStorage } from "node:async_hooks";
import { t } from "@boathook/i18n";
import { CommandTimeout } from "./timeout.ts";

export type Work<T> = { result: Promise<T>; settled: Promise<void> };
const current = new AsyncLocalStorage<Operation>();

export function childOperation<T>(
	signal: AbortSignal,
	timeout: number | undefined,
	run: (signal: AbortSignal, deadline?: number) => Promise<T>,
): Work<T> {
	const parent = current.getStore();
	return new Operation(undefined, parent).start(signal, timeout, run);
}

// A deadline ends the caller's wait and revokes dispatch. Resource owners
// settle their own cleanup before returning the reservation to the scheduler.
export class Operation {
	private readonly children = new Set<Operation>();
	private readonly cancellation = new AbortController();
	private readonly completion = Promise.withResolvers<void>();
	private timer?: ReturnType<typeof setTimeout>;
	private deadline?: number;
	private phase: "running" | "draining" = "running";
	private finished = false;

	constructor(
		private readonly changed?: () => void,
		private readonly parent?: Operation,
	) {}

	cancel(reason?: unknown) {
		if (this.cancellation.signal.aborted) return;
		// Synchronous abort listeners can start cleanup. Attribute it to the
		// cancelled operation even when a timer or another scope fired the abort.
		current.run(this, () => this.cancellation.abort(reason));
		for (const child of this.children) child.cancel(reason);
	}

	private notify() {
		if (this.parent) this.parent.notify();
		else this.changed?.();
	}

	get earliest(): number {
		let value = this.deadline ?? Infinity;
		for (const child of this.children) value = Math.min(value, child.earliest);
		return value;
	}

	get status(): "running" | "draining" {
		if (this.phase === "draining") return this.phase;
		for (const child of this.children)
			if (child.status === "draining") return "draining";
		return "running";
	}

	start<T>(
		outer: AbortSignal | undefined,
		timeout: number | undefined,
		run: (signal: AbortSignal, deadline?: number) => Promise<T>,
	): Work<T> {
		if (this.parent?.finished)
			throw new Error(t("runtime.operation.parentOperationHasEnded"));
		const result = Promise.withResolvers<T>();
		const { signal } = this.cancellation;
		const abort = () => this.cancel(outer?.reason);
		if (outer?.aborted) abort();
		else outer?.addEventListener("abort", abort, { once: true });
		this.parent?.children.add(this);
		if (timeout !== undefined) {
			this.deadline = performance.now() + timeout;
			this.timer = setTimeout(() => {
				const error = new CommandTimeout(timeout);
				this.phase = "draining";
				result.reject(error);
				this.cancel(error);
				// The event loop handled this deadline. A slow remote response
				// is not evidence that the daemon has stopped responding.
				this.deadline = undefined;
				this.notify();
			}, timeout);
		}
		this.notify();
		void current.run(this, async () => {
			try {
				signal.throwIfAborted();
				result.resolve(await run(signal, this.deadline));
			} catch (error) {
				result.reject(error);
			} finally {
				await this.finish();
				outer?.removeEventListener("abort", abort);
			}
		});
		return { result: result.promise, settled: this.completion.promise };
	}

	private async finish() {
		this.finished = true;
		// An early result cannot remove the only deadline covering a child.
		await Promise.all(
			Array.from(this.children, (child) => child.completion.promise),
		);
		clearTimeout(this.timer);
		this.deadline = undefined;
		this.parent?.children.delete(this);
		this.notify();
		this.completion.resolve();
	}
}
