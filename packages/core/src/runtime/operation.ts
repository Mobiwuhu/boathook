import { AsyncLocalStorage } from "node:async_hooks";
import { t } from "@boathook/i18n";
import { CommandTimeout } from "./timeout.ts";

export type Recovery = {
	graceMs: number;
	fail: (error?: unknown) => void;
	changed: () => void;
};
export type Work<T> = { result: Promise<T>; settled: Promise<void> };
type Use = { interrupt: () => Promise<void>; label?: string };
const current = new AsyncLocalStorage<Operation>();

// Only the resource owner knows how to interrupt this particular use.
export function onInterrupt(interrupt: Use["interrupt"], label?: string) {
	return current.getStore()?.register({ interrupt, label });
}

export function childOperation<T>(
	signal: AbortSignal,
	timeout: number | undefined,
	run: (signal: AbortSignal, deadline?: number) => Promise<T>,
): Work<T> {
	const parent = current.getStore();
	return new Operation(parent?.recovery, parent).start(signal, timeout, run);
}

// A reply, the end of a use, and the end of all work are distinct events.
export class Operation {
	private readonly children = new Set<Operation>();
	private readonly uses = new Set<Use>();
	private readonly cancellation = new AbortController();
	private readonly completion = Promise.withResolvers<void>();
	private timer?: ReturnType<typeof setTimeout>;
	private deadline?: number;
	private phase: "running" | "draining" | "recovering" = "running";
	private stopping?: Promise<void>;
	private finished = false;

	constructor(
		readonly recovery?: Recovery,
		private readonly parent?: Operation,
	) {}

	cancel(reason?: unknown) {
		if (this.cancellation.signal.aborted) return;
		// Synchronous abort listeners can start cleanup. Attribute it to the
		// cancelled operation even when a timer or another scope fired the abort.
		current.run(this, () => this.cancellation.abort(reason));
		for (const child of this.children) child.cancel(reason);
	}

	register(use: Use) {
		if (this.finished || this.stopping) return;
		this.uses.add(use);
		return () => this.uses.delete(use);
	}

	get earliest(): number {
		let value = this.deadline ?? Infinity;
		for (const child of this.children) value = Math.min(value, child.earliest);
		return value;
	}

	get status(): { phase: Operation["phase"]; label?: string } {
		const labels = new Set(Array.from(this.uses, (use) => use.label));
		let current: Operation["status"] = {
			phase: this.phase,
			label: labels.size === 1 ? labels.values().next().value : undefined,
		};
		for (const child of this.children) {
			const status = child.status;
			if (status.phase === "recovering") return status;
			if (
				current.phase === "running" &&
				(status.phase !== "running" || !current.label)
			)
				current = status;
		}
		return current;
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
				if (this.recovery)
					this.timer = setTimeout(() => this.recover(), this.recovery.graceMs);
				result.reject(error);
				this.cancel(error);
			}, timeout);
		}
		this.recovery?.changed();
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

	private interrupt(): boolean {
		if (this.stopping) return true;
		let claimed = false;
		for (const child of this.children) if (child.interrupt()) claimed = true;
		if (!this.uses.size) return claimed;
		// Publish before invoking callbacks. A close event can synchronously
		// retire a use or reenter cleanup. Never queue behind normal cleanup.
		const claim = Promise.withResolvers<void>();
		this.stopping = claim.promise;
		const pending = [];
		for (const use of this.uses)
			pending.push(current.run(this, () => Promise.try(use.interrupt)));
		claim.resolve(
			Promise.allSettled(pending).then((results) => {
				const failure = results.find((result) => result.status === "rejected");
				if (failure) this.recovery?.fail(failure.reason);
			}),
		);
		return true;
	}

	private recover() {
		const recovery = this.recovery;
		if (!recovery) return;
		this.phase = "recovering";
		if (!this.interrupt()) return recovery.fail();
		this.timer = setTimeout(() => recovery.fail(), recovery.graceMs);
	}

	private async finish() {
		this.finished = true;
		this.uses.clear();
		// An early result cannot remove the only deadline covering a child.
		await Promise.all(
			Array.from(this.children, (child) => child.completion.promise),
		);
		await this.stopping;
		clearTimeout(this.timer);
		this.deadline = undefined;
		this.parent?.children.delete(this);
		this.recovery?.changed();
		this.completion.resolve();
	}
}
