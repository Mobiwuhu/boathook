import { t } from "@boathook/i18n";
import { CommandError, isCommandError } from "@boathook/plugin-sdk";
import type { Frame, Page } from "playwright";
import { DetailedCommandError } from "../ipc/result.ts";
import { driverCall, rollbackSignal } from "../runtime/timeout.ts";

const INPUT_DRAIN_MS = 1500;

export class UnsettledInput extends CommandError {
	constructor() {
		super(
			"INPUT_CLEANUP_FAILED",
			t("browser.environment.reopenThisTabBeforeSendingInput"),
		);
	}
}

// Allow a physical input to finish before releasing it. If Chrome never
// acknowledges the dispatch, fence the input instead of guessing its state.
export async function waitForInput<T>(
	signal: AbortSignal | undefined,
	reply: Promise<T>,
): Promise<T> {
	if (!signal) return reply;
	const expired = Promise.withResolvers<never>();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const stop = () => {
		timer = setTimeout(
			() => expired.reject(new UnsettledInput()),
			INPUT_DRAIN_MS,
		);
	};
	if (signal.aborted) stop();
	else signal.addEventListener("abort", stop, { once: true });
	try {
		return await Promise.race([reply, expired.promise]);
	} finally {
		clearTimeout(timer);
		signal.removeEventListener("abort", stop);
	}
}

export const MAX_INPUT_HOLD_MS = 30_000;
export const DEFAULT_INPUT_HOLD_MS = 10_000;

export type ModifiedPointer = { modifiers: readonly string[] };
export type InputUse =
	| ModifiedPointer
	| "direct"
	| "pointer"
	| "unheld"
	| "keyboard"
	| { releasedModifiers: ReadonlySet<string> };
export type HeldInput =
	| { kind: "keyboard"; value: string }
	| { kind: "mouse"; value: "left" | "middle" | "right"; moved?: boolean };

type Lease = {
	tabId: string;
	owner: string;
	inputs: HeldInput[];
	expiresAt: number;
	timer: ReturnType<typeof setTimeout>;
	unwatch: () => void;
	cleaning?: Promise<void>;
};
type Work = {
	owner?: string;
	unsettled?: UnsettledInput;
	cancellation: AbortController;
	settled: PromiseWithResolvers<void>;
};

export function inputModifier(key: string): string | undefined {
	if (key === "ControlOrMeta")
		return process.platform === "darwin" ? "Meta" : "Control";
	return /^(Alt|Control|Meta|Shift)(?:Left|Right)?$/.exec(key)?.[1];
}

function send(page: Page, input: HeldInput, phase: "down" | "up") {
	return input.kind === "keyboard"
		? page.keyboard[phase](input.value)
		: page.mouse[phase]({ button: input.value });
}

// Chromium's public Escape operation cancels an intercepted HTML drag.
// Releasing first would deliver a drop. Never fall through to up if cancellation failed.
async function abortInput(page: Page, input: HeldInput, signal?: AbortSignal) {
	if (input.kind === "mouse" && input.value === "left" && input.moved)
		await driverCall(signal, () => page.keyboard.press("Escape"));
	await driverCall(signal, () => send(page, input, "up"));
}

function describeHold(lease: Lease, now: number) {
	const mouse = lease.inputs.find((input) => input.kind === "mouse");
	const keyboard = lease.inputs.some((input) => input.kind === "keyboard");
	const kind = mouse ? (keyboard ? "both" : "mouse") : "keyboard";
	const input = mouse
		? t(keyboard ? "browser.inputHolds.both" : "browser.inputHolds.mouse", {
				button: mouse.value,
			})
		: t("browser.inputHolds.keyboard");
	const { tabId, expiresAt } = lease;
	// Cleanup may be waiting for Chrome or have failed. A deadline is not a release receipt.
	const remainingMs = lease.cleaning ? null : Math.max(0, expiresAt - now);
	const text =
		remainingMs === null
			? t("browser.inputHolds.releaseUnconfirmed", { tabId, input })
			: t("browser.inputHolds.expiresIn", { tabId, input, ms: remainingMs });
	return {
		text,
		details: {
			tabId,
			kind,
			...(mouse && { button: mouse.value }),
			expiresAt,
			remainingMs,
		},
	};
}

function busy(lease: Lease) {
	const { text, details } = describeHold(lease, Date.now());
	return new DetailedCommandError(
		"INPUT_HELD",
		lease.cleaning
			? text
			: t("browser.inputHolds.inputHeldThisTabByAnother", { hold: text }),
		details,
	);
}

function noHold() {
	return new CommandError(
		"INPUT_HOLD_NOT_FOUND",
		t("browser.inputHolds.noMatchingInputHoldThisTab"),
		2,
	);
}

export class InputHolds {
	private readonly leases = new Map<Page, Lease>();
	private readonly work = new Map<Page, Work>();

	constructor(
		private readonly onError: (error: unknown) => void,
		private readonly ordered: <T>(run: () => T) => T,
	) {}

	assertIdle(isBusy?: (tabId: string) => boolean) {
		if (!this.leases.size) return;
		// An earlier command on the same tab may still release its hold.
		if (isBusy && this.leases.values().every(({ tabId }) => isBusy(tabId)))
			return;
		const now = Date.now();
		const holds = Array.from(this.leases.values(), (lease) =>
			describeHold(lease, now),
		);
		throw new DetailedCommandError(
			"INPUT_HELD",
			t("browser.inputHolds.releaseHeldInputBeforeRunningSession", {
				holds: holds.map((hold) => hold.text).join(" "),
			}),
			{ holds: holds.map((hold) => hold.details) },
		);
	}

	private conflict(page: Page, owner: string | undefined) {
		const lease = this.leases.get(page);
		return lease && (lease.owner !== owner || lease.cleaning)
			? lease
			: undefined;
	}

	owns(page: Page, owner: string | undefined) {
		return !this.conflict(page, owner);
	}

	assertAvailable(page: Page, owner: string | undefined) {
		const lease = this.conflict(page, owner);
		if (lease) throw busy(lease);
		if (owner && !this.leases.has(page)) throw noHold();
	}

	assertCompatible(page: Page, use: InputUse | undefined) {
		if (!use || use === "direct") return;
		const inputs = this.leases.get(page)?.inputs;
		if (!inputs) return;
		const conflict = () =>
			new CommandError(
				"INPUT_HOLD_CONFLICT",
				t("browser.inputHolds.thisActionCanReleaseHeldInput"),
				2,
			);
		if (use === "unheld" || (typeof use === "object" && "modifiers" in use))
			throw conflict();
		if (use === "pointer") {
			if (inputs.some(({ kind }) => kind === "mouse")) throw conflict();
			return;
		}
		const key = inputs.find(({ kind }) => kind === "keyboard")?.value;
		if (!key) return;
		const modifier = inputModifier(key);
		if (
			!modifier ||
			(typeof use === "object" && use.releasedModifiers.has(modifier))
		)
			throw conflict();
	}

	async run<T>(
		raw: Page,
		owner: string | undefined,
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
				t("browser.inputHolds.heldInputCouldNotBeReleased"),
			);
		if (active && active.owner !== owner) throw busy(active);
		if (!active && owner !== undefined) throw noHold();
		signal.throwIfAborted();
		const operation: Work = {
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
			if (error instanceof UnsettledInput) operation.unsettled = error;
			// Decoded command errors such as a mismatched release leave the hold intact.
			// A driver exception may follow a partial input or timeout.
			if (
				!active ||
				!isCommandError(error) ||
				error.code === "INPUT_CLEANUP_FAILED" ||
				error.code === "TAB_KEEP_ROLLBACK_FAILED"
			)
				void this.revoke(raw, error);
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
			// Cleanup stays bound to the admitted raw page even after cancellation
			// fences new actions on its exposed view.
			drag: async (perform: () => Promise<void>) => {
				try {
					await this.ordered(perform);
				} catch (error) {
					if (error instanceof UnsettledInput) throw error;
					if (!raw.isClosed()) {
						try {
							await abortInput(
								raw,
								{
									kind: "mouse",
									value: "left",
									moved: true,
								},
								rollbackSignal(),
							);
						} catch (cleanup) {
							throw new CommandError(
								"INPUT_CLEANUP_FAILED",
								String(error) +
									t("browser.inputHolds.dragCancellationFailedReopenTab") +
									String(cleanup),
							);
						}
					}
					throw error;
				}
			},
			move: async <T>(perform: () => Promise<T>) => {
				signal.throwIfAborted();
				const mouse = this.leases
					.get(raw)
					?.inputs.find((input) => input.kind === "mouse");
				if (!mouse) return perform();
				mouse.moved = true;
				return this.ordered(perform);
			},
			down: async (input: HeldInput, duration?: number) => {
				signal.throwIfAborted();
				if (!operation)
					throw new Error(
						t("browser.inputHolds.inputHoldsRequireAdmittedPageWork"),
					);
				let lease = this.leases.get(raw);
				if (lease && lease.owner !== operation.owner) throw busy(lease);
				if (lease && duration !== undefined)
					throw new CommandError(
						"INVALID_ARGUMENTS",
						t("browser.inputHolds.chooseHoldDurationFirstPress"),
						2,
					);
				if (lease?.inputs.some(({ kind }) => kind === input.kind))
					throw new CommandError(
						"INPUT_ALREADY_HELD",
						t("browser.inputHolds.releaseExistingKeyOrButtonThis"),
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
									t("browser.inputHolds.inputHoldEndedNavigation"),
								),
							);
					};
					lease = {
						tabId,
						owner,
						inputs: [],
						expiresAt: Date.now() + timeout,
						timer: setTimeout(
							() =>
								void this.revoke(
									raw,
									new CommandError(
										"INPUT_HOLD_EXPIRED",
										t("browser.inputHolds.inputHoldExpired"),
									),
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
					await this.ordered(() => send(page, input, "down"));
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
					inputHold: lease.owner,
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
					await this.ordered(() => send(page, input, "up"));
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
						await this.ordered(() => abortInput(page, input));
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
				// Finish any ordered hold or drag before sending its release.
				if (operation) await operation.settled.promise;
				if (operation?.unsettled) throw operation.unsettled;
				if (!page.isClosed()) {
					const cleanup = AbortSignal.timeout(INPUT_DRAIN_MS);
					for (const input of [...lease.inputs].reverse())
						await abortInput(page, input, cleanup);
				}
				recovered = true;
			} catch (error) {
				// Leave a failed lease fenced until its owner closes the tab.
				if (!page.isClosed()) this.onError(error);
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
			new CommandError(
				"TAB_GONE",
				t("browser.inputHolds.tabHoldingInputClosed"),
			),
		);
	}

	async release() {
		await Promise.all([...this.leases.keys()].map((page) => this.revoke(page)));
	}
}

export type PageInputHolds = ReturnType<InputHolds["forPage"]>;
