import { CommandError, isCommandError } from "@boathook/plugin-sdk";
import type { Frame, Page } from "playwright";
import { withTimeout } from "../runtime/timeout.ts";

export const MAX_INPUT_HOLD_MS = 30_000;
export const DEFAULT_INPUT_HOLD_MS = 10_000;
export type InputOwner = string | symbol;
export type InputUse =
	| "direct"
	| "pointer"
	| "modifiedPointer"
	| "keyboard"
	| "chords";
export type HeldInput =
	| { kind: "keyboard"; value: string }
	| { kind: "mouse"; value: "left" | "middle" | "right" };

type Lease = {
	owner: InputOwner;
	inputs: HeldInput[];
	expiresAt: number;
	timer: ReturnType<typeof setTimeout>;
	unwatch: () => void;
	cleaning?: Promise<void>;
};
type Work = {
	owner?: InputOwner;
	cancellation: AbortController;
	settled: PromiseWithResolvers<void>;
};

function send(page: Page, input: HeldInput, phase: "down" | "up") {
	return input.kind === "keyboard"
		? page.keyboard[phase](input.value)
		: page.mouse[phase]({ button: input.value });
}

function busy() {
	return new CommandError(
		"INPUT_HELD",
		"Input is held on this tab by another caller. Use its input hold ID or wait for release.",
		2,
	);
}

function noHold() {
	return new CommandError(
		"INPUT_HOLD_NOT_FOUND",
		"No matching input hold on this tab. It may have expired or been released.",
		2,
	);
}

export class InputHolds {
	private readonly leases = new Map<Page, Lease>();
	private readonly work = new Map<Page, Work>();

	constructor(private readonly onError: (error: unknown) => void) {}

	assertIdle() {
		if (this.leases.size)
			throw new CommandError(
				"INPUT_HELD",
				"Release the held input before running a session-wide command.",
				2,
			);
	}

	owns(page: Page, owner: InputOwner | undefined) {
		const lease = this.leases.get(page);
		return !lease || (lease.owner === owner && !lease.cleaning);
	}

	assertCompatible(page: Page, use: InputUse | undefined, args: string[]) {
		if (!use || use === "direct") return;
		const inputs = this.leases.get(page)?.inputs;
		if (!inputs) return;
		const conflict = () =>
			new CommandError(
				"INPUT_HOLD_CONFLICT",
				"This action can release held input. Release it explicitly first.",
				2,
			);
		if (use === "pointer" || use === "modifiedPointer") {
			if (
				use === "modifiedPointer" ||
				inputs.some(({ kind }) => kind === "mouse")
			)
				throw conflict();
			return;
		}
		const key = inputs.find(({ kind }) => kind === "keyboard")?.value;
		if (!key) return;
		const modifier = /^(Alt|Control|Meta|Shift)(Left|Right)?$/.exec(key)?.[1];
		if (!modifier) throw conflict();
		if (
			use === "chords" &&
			args.some((chord) =>
				chord
					.split("+")
					.some(
						(part) =>
							part.startsWith(modifier) ||
							(part === "ControlOrMeta" &&
								["Control", "Meta"].includes(modifier)),
					),
			)
		)
			throw conflict();
	}

	async run<T>(
		raw: Page,
		owner: InputOwner | undefined,
		signal: AbortSignal,
		run: (signal: AbortSignal) => Promise<T>,
	): Promise<T> {
		signal.throwIfAborted();
		const lease = this.leases.get(raw);
		if (lease?.cleaning) await lease.cleaning;
		const active = this.leases.get(raw);
		if (active?.cleaning)
			throw new CommandError(
				"INPUT_CLEANUP_FAILED",
				"The held input could not be released. Close this tab before sending more input.",
			);
		if (active && active.owner !== owner) throw busy();
		if (!active && typeof owner === "string") throw noHold();
		signal.throwIfAborted();
		const operation = {
			owner,
			cancellation: new AbortController(),
			settled: Promise.withResolvers<void>(),
		};
		this.work.set(raw, operation);
		const stop = () => void this.revoke(raw, signal.reason);
		signal.addEventListener("abort", stop, { once: true });
		try {
			const result = await run(
				AbortSignal.any([signal, operation.cancellation.signal]),
			);
			operation.cancellation.signal.throwIfAborted();
			return result;
		} catch (error) {
			// Decoded command errors such as a mismatched release leave the hold intact.
			// A driver exception may follow a partial input or timeout.
			if (!isCommandError(error)) void this.revoke(raw, error);
			throw error;
		} finally {
			signal.removeEventListener("abort", stop);
			this.work.delete(raw);
			operation.settled.resolve();
			await this.leases.get(raw)?.cleaning;
		}
	}

	forPage(raw: Page, page: Page, tabId: string, signal: AbortSignal) {
		const operation = this.work.get(raw);
		return {
			down: async (input: HeldInput, duration?: number) => {
				signal.throwIfAborted();
				if (!operation)
					throw new Error("Input holds require admitted page work.");
				let lease = this.leases.get(raw);
				if (lease && lease.owner !== operation.owner) throw busy();
				if (lease && duration !== undefined)
					throw new CommandError(
						"INVALID_ARGUMENTS",
						"Choose the hold duration on the first press.",
						2,
					);
				if (lease?.inputs.some(({ kind }) => kind === input.kind))
					throw new CommandError(
						"INPUT_ALREADY_HELD",
						"Release the existing key or button of this kind first.",
						2,
					);
				if (!lease) {
					const owner = operation.owner ?? crypto.randomUUID();
					operation.owner = owner;
					const timeout = duration ?? DEFAULT_INPUT_HOLD_MS;
					const changed = (frame: Frame) => {
						if (frame === raw.mainFrame())
							void this.revoke(
								raw,
								new CommandError(
									"INPUT_HOLD_NAVIGATED",
									"Input hold ended on navigation.",
								),
							);
					};
					lease = {
						owner,
						inputs: [],
						expiresAt: Date.now() + timeout,
						timer: setTimeout(
							() =>
								void this.revoke(
									raw,
									new CommandError("INPUT_HOLD_EXPIRED", "Input hold expired."),
								),
							timeout,
						),
						unwatch: () => raw.off("framenavigated", changed),
					};
					this.leases.set(raw, lease);
					raw.on("framenavigated", changed);
				}
				// Record before dispatch in case the driver fails after applying the input.
				lease.inputs.push(input);
				try {
					await send(page, input, "down");
					signal.throwIfAborted();
				} catch (error) {
					if (
						input.kind === "keyboard" &&
						error instanceof Error &&
						error.message.includes("Unknown key:")
					) {
						lease.inputs.pop();
						if (!lease.inputs.length && !lease.cleaning)
							this.forget(raw, lease);
						throw new CommandError("INVALID_KEY", error.message, 2);
					}
					void this.revoke(raw, error);
					throw error;
				}
				return {
					tabId,
					pressed: input.value,
					expiresAt: lease.expiresAt,
					inputHold: typeof lease.owner === "string" ? lease.owner : undefined,
				};
			},
			up: async (input: HeldInput) => {
				const lease = this.leases.get(raw);
				const index =
					lease?.inputs.findIndex(
						({ kind, value }) => kind === input.kind && value === input.value,
					) ?? -1;
				if (!lease || lease.owner !== operation?.owner || index < 0)
					throw noHold();
				try {
					await send(page, input, "up");
				} catch (error) {
					void this.revoke(raw, error);
					throw error;
				}
				lease.inputs.splice(index, 1);
				if (lease.inputs.length === 0 && !lease.cleaning)
					this.forget(raw, lease);
				return { tabId, released: input.value };
			},
			cancel: async () => {
				const lease = this.leases.get(raw);
				if (!lease || lease.owner !== operation?.owner) throw noHold();
				const released = lease.inputs.map(({ value }) => value);
				try {
					for (const input of [...lease.inputs].reverse()) {
						await send(page, input, "up");
						lease.inputs.pop();
					}
				} catch (error) {
					void this.revoke(raw, error);
					throw error;
				}
				if (!lease.cleaning) this.forget(raw, lease);
				return { tabId, released };
			},
		};
	}

	private forget(page: Page, lease: Lease) {
		clearTimeout(lease.timer);
		lease.unwatch();
		this.leases.delete(page);
	}

	private revoke(page: Page, reason?: unknown): Promise<void> | undefined {
		const lease = this.leases.get(page);
		if (!lease) return;
		if (lease.cleaning) return lease.cleaning;
		const operation = this.work.get(page);
		lease.cleaning = Promise.resolve().then(async () => {
			let recovered = false;
			try {
				if (operation) await withTimeout(() => operation.settled.promise, 1500);
				if (!page.isClosed())
					await withTimeout(async () => {
						for (const input of [...lease.inputs].reverse())
							await send(page, input, "up");
					}, 1500);
				recovered = true;
			} catch (error) {
				if (!page.isClosed()) {
					this.onError(error);
					await withTimeout(
						() => page.close({ runBeforeUnload: false }),
						1500,
					).catch(this.onError);
				}
			} finally {
				if (recovered || page.isClosed()) this.forget(page, lease);
			}
		});
		if (reason !== undefined) operation?.cancellation.abort(reason);
		return lease.cleaning;
	}

	close(page: Page) {
		return this.revoke(page);
	}

	closed(page: Page) {
		const lease = this.leases.get(page);
		if (lease?.cleaning) {
			this.forget(page, lease);
			return;
		}
		// A page operation can itself be waiting for this close event.
		void this.revoke(
			page,
			new CommandError("TAB_GONE", "The tab holding input closed."),
		);
	}

	async release(owner?: InputOwner) {
		await Promise.all(
			[...this.leases]
				.filter(([, lease]) => owner === undefined || lease.owner === owner)
				.map(([page]) => this.revoke(page)),
		);
	}
}

export type PageInputHolds = ReturnType<InputHolds["forPage"]>;
