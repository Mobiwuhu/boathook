import { t } from "@boathook/i18n";
import { CommandError, isCommandError } from "@boathook/plugin-sdk";
import type { CDPSession, Page } from "playwright";

import {
	DEFAULT_OPERATION_TIMEOUT_MS,
	driverCall,
	rollbackSignal,
	waitForResult,
} from "../runtime/timeout.ts";
import { type CaptureOptions, PageImages } from "./capture.ts";
import {
	type Display,
	desktop,
	differences,
	measure,
	PageDisplay,
	prepareDisplay,
} from "./display.ts";
import { UnsettledInput, waitForInput } from "./input-holds.ts";
import { applyKeepMode, type KeepMode } from "./lifecycle.ts";
import type { StealthOpts } from "./stealth.ts";
import { type TouchContact, touchContact } from "./touch.ts";

export type Throttle = {
	preset?: string;
	download: number;
	upload: number;
	latency: number;
};

type Attached = {
	client: CDPSession;
	images: PageImages;
	controller: PageDisplay;
	display: Display;
	disconnected: boolean;
	networkUnknown: boolean;
	keepMode: KeepMode | "unknown";
	inputUnknown?: boolean;
	limit?: Throttle;
};

function connected(target: Attached) {
	if (target.disconnected)
		throw new CommandError(
			"ENVIRONMENT_DISCONNECTED",
			t("browser.environment.chromeDetachedPageConnectionReopenTab"),
		);
	return target.client;
}

async function network(
	target: Attached,
	offline: boolean,
	limit: Throttle | undefined,
	signal?: AbortSignal,
) {
	await driverCall(signal, () =>
		connected(target).send("Network.emulateNetworkConditions", {
			offline,
			downloadThroughput: limit?.download ?? -1,
			uploadThroughput: limit?.upload ?? -1,
			latency: limit?.latency ?? 0,
		}),
	);
	connected(target);
	target.networkUnknown = false;
}

// A managed Page owns its CDP session. Commands only borrow the settings for
// their admitted page. Serialize default changes here without reserving every tab.
export class BrowserEnvironment {
	private readonly pages = new Map<Page, Attached>();
	private offline = false;
	private readonly initial: Display;
	private defaults: Display;
	constructor(private readonly opts?: StealthOpts) {
		this.initial = this.defaults = desktop(undefined, 1, opts?.userAgent);
	}
	private pending = Promise.resolve();

	// Browser-created popups can arrive even during an exclusive command. Order
	// their initial settings with commits without waiting for navigation or hooks.
	private serialize(run: () => Promise<void>, signal?: AbortSignal) {
		const previous = this.pending;
		const result = waitForResult(signal, previous).then(() => {
			signal?.throwIfAborted();
			return run();
		});
		// A cancelled waiter can leave immediately but cannot let a later writer
		// overtake the current owner while it is still restoring its settings.
		this.pending = Promise.allSettled([previous, result]).then(() => {});
		return result;
	}

	async attach(page: Page, client: CDPSession, managed = true) {
		const controller = new PageDisplay(client, this.initial);
		const target: Attached = {
			client,
			controller,
			images: new PageImages(controller),
			display: this.initial,
			disconnected: false,
			networkUnknown: false,
			keepMode: "live",
		};
		client.once("close", () => {
			target.disconnected = true;
		});
		await this.serialize(async () => {
			// Browser-created popups have no command deadline of their own.
			const signal = AbortSignal.timeout(DEFAULT_OPERATION_TIMEOUT_MS);
			// Use the same CDP session for the default and later tab keep changes.
			await driverCall(signal, () =>
				client.send("Emulation.setFocusEmulationEnabled", {
					enabled: true,
				}),
			);
			if (this.opts) await prepareDisplay(client, signal);
			if (managed) {
				target.display = this.defaults;
				if (this.opts || target.display !== this.initial)
					await controller.apply(target.display, this.opts, signal);
			} else if (this.opts) {
				// Scratch pages use page.setViewportSize(). A second CDP override
				// would replace the requested dimensions on navigation.
				await controller.applyUserAgent(
					this.initial.userAgent,
					this.opts,
					signal,
				);
			}
			if (this.offline) await network(target, true, undefined, signal);
			connected(target);
			if (page.isClosed())
				throw new Error(
					t("browser.environment.pageClosedDuringEnvironmentPreparation"),
				);
			this.pages.set(page, target);
		});
	}

	release(page: Page) {
		// Chrome closes target sessions with the page. Never detach a live session
		// after an individual command: that would undo emulation in Chrome.
		this.pages.delete(page);
	}

	private async changeNetwork(
		targets: Iterable<Attached>,
		offline: boolean,
		limitFor: (target: Attached) => Throttle | undefined,
		signal?: AbortSignal,
	) {
		const touched: Attached[] = [];
		try {
			for (const target of targets) {
				signal?.throwIfAborted();
				connected(target);
				touched.push(target);
				await network(target, offline, limitFor(target), signal);
			}
			signal?.throwIfAborted();
		} catch (error) {
			let failures = 0;
			const cleanup = rollbackSignal();
			await Promise.all(
				touched.map(async (target) => {
					try {
						await network(target, this.offline, target.limit, cleanup);
					} catch {
						target.networkUnknown = true;
						failures++;
					}
				}),
			);
			if (failures)
				throw new CommandError(
					"NETWORK_ROLLBACK_FAILED",
					t("browser.environment.couldNotRestoreNetworkSettingsPage", {
						value: String(error),
						failures,
					}),
				);
			throw error;
		}
	}

	setOffline(offline: boolean, signal?: AbortSignal) {
		return this.serialize(async () => {
			await this.changeNetwork(
				this.pages.values(),
				offline,
				(target) => target.limit,
				signal,
			);
			this.offline = offline;
		}, signal);
	}

	forPage(raw: Page, signal?: AbortSignal, page = raw) {
		const target = this.pages.get(raw);
		if (!target)
			throw new CommandError(
				"TAB_GONE",
				t("browser.environment.pageEnvironmentUnavailable"),
			);
		return {
			// Chromium pauses animation frames on hidden pages. Keep Playwright's
			// actionability checks running for the duration of input, without selecting
			// a different tab or permanently defeating Chrome's background scheduling.
			withInputFocus: async <T>(
				run: () => T | Promise<T>,
				modifiers: readonly string[] = [],
			): Promise<{ value: T; recovery?: CommandError }> => {
				if (target.inputUnknown)
					throw new CommandError(
						"INPUT_CLEANUP_FAILED",
						t("browser.environment.reopenThisTabBeforeSendingInput"),
					);
				if (target.keepMode !== "live" && target.keepMode !== "throttled")
					throw new CommandError(
						"TAB_NOT_ACTIVE",
						t("browser.environment.useTabSwitchResumeThisTab"),
						2,
					);
				// Restoring focus emulation can stall behind a navigation. A page
				// already receiving native input needs no emulation to begin with.
				const temporaryFocus =
					target.keepMode === "throttled" &&
					(
						await waitForResult(
							signal,
							connected(target).send("Runtime.evaluate", {
								expression:
									'document.visibilityState === "visible" && document.hasFocus()',
								returnByValue: true,
							}),
						)
					).result?.value !== true;
				signal?.throwIfAborted();
				const focus = (enabled: boolean) =>
					connected(target).send("Emulation.setFocusEmulationEnabled", {
						enabled,
					});
				const pressed: string[] = [];
				// The public driver restores click modifiers on success only. Own both
				// ends of each key pair through cancellation and driver settlement.
				const perform = async () => {
					if (temporaryFocus) await driverCall(signal, () => focus(true));
					for (const key of modifiers) {
						signal?.throwIfAborted();
						pressed.push(key);
						await waitForInput(signal, raw.keyboard.down(key));
					}
					signal?.throwIfAborted();
					return run();
				};
				const result = await perform().then(
					(value) => ({ value }),
					(error) => ({ error }),
				);
				// Resuming Chrome's scheduling cannot release an uncertain physical input.
				if (
					"error" in result &&
					isCommandError(result.error) &&
					result.error.code === "INPUT_CLEANUP_FAILED"
				)
					target.inputUnknown = true;
				const failures: string[] = [];
				const cleanup = rollbackSignal();
				for (const key of pressed.reverse()) {
					if (
						raw.isClosed() ||
						("error" in result && result.error instanceof UnsettledInput)
					)
						break;
					try {
						await driverCall(cleanup, () => raw.keyboard.up(key));
					} catch (error) {
						if (!raw.isClosed()) {
							target.inputUnknown = true;
							failures.push(
								t("browser.environment.couldNotReleaseReopenTab", {
									key,
									error,
								}),
							);
						}
					}
				}
				if (temporaryFocus && !raw.isClosed()) {
					try {
						await driverCall(cleanup, () => focus(false));
					} catch (error) {
						if (!raw.isClosed()) {
							target.keepMode = "unknown";
							failures.push(
								t(
									"browser.environment.couldNotRestoreBackgroundSchedulingAfter",
									{ error },
								),
							);
						}
					}
				}
				// Preserve an unknown dispatch even if focus restoration also failed.
				if ("error" in result && result.error instanceof UnsettledInput)
					throw result.error;
				if (!failures.length) {
					if ("error" in result) throw result.error;
					return result;
				}
				const code = target.inputUnknown
					? "INPUT_CLEANUP_FAILED"
					: "TAB_KEEP_ROLLBACK_FAILED";
				if ("error" in result)
					throw new CommandError(
						code,
						[String(result.error), ...failures].join("\n"),
					);
				return {
					...result,
					recovery: new CommandError(code, failures.join("\n")),
				};
			},
			async resumeForForeground() {
				if (target.keepMode === "frozen" || target.keepMode === "unknown")
					await this.setKeep("throttled");
			},
			setKeep: async (mode: KeepMode) => {
				signal?.throwIfAborted();
				const previous = target.keepMode;
				try {
					const result = await applyKeepMode(connected(target), mode, signal);
					signal?.throwIfAborted();
					connected(target);
					target.keepMode = mode;
					return result;
				} catch (error) {
					try {
						await applyKeepMode(
							connected(target),
							previous === "unknown" ? "throttled" : previous,
							rollbackSignal(),
						);
						target.keepMode = previous === "unknown" ? "throttled" : previous;
					} catch (restore) {
						target.keepMode = "unknown";
						throw new CommandError(
							"TAB_KEEP_ROLLBACK_FAILED",
							String(error) +
								t("browser.environment.couldNotRestorePreviousChromeTab") +
								String(restore),
						);
					}
					throw error;
				}
			},
			touch: (contact: TouchContact) =>
				touchContact(connected(target), contact, signal),
			capture: (options: CaptureOptions) => {
				connected(target);
				return target.images.take(page, options, signal);
			},
			sampleImage: (options: Pick<CaptureOptions, "viewport" | "locator">) => {
				connected(target);
				return target.images.sample(page, options, signal);
			},
			saveImage: (options: Pick<CaptureOptions, "path" | "viewport">) => {
				connected(target);
				return target.images.save(page, options, signal);
			},
			imagePoint: (id: string, point: { x: number; y: number }) =>
				target.images.point(page, id, point),
			inspect: async () => {
				const actual = await driverCall(signal, () => measure(page));
				connected(target);
				return {
					defaults: this.defaults,
					applied: target.display,
					actual,
					differences: differences(target.display, actual),
					driver: page.viewportSize(),
				};
			},
			setDisplay: (display: Display) =>
				this.serialize(async () => {
					signal?.throwIfAborted();
					connected(target);
					const desired = {
						...display,
						userAgent: display.userAgent || this.initial.userAgent,
					};
					try {
						await target.controller.apply(desired, this.opts, signal);
						const delta = differences(
							desired,
							await driverCall(signal, () => measure(page)),
						);
						if (delta.length)
							throw new Error(
								t("browser.environment.chromeDidNotApply", {
									delta: delta.join(", "),
								}),
							);
						signal?.throwIfAborted();
						connected(target);
						target.display = this.defaults = desired;
					} catch (error) {
						try {
							const cleanup = rollbackSignal();
							await target.controller.apply(target.display, this.opts, cleanup);
							const delta = differences(
								target.display,
								await driverCall(cleanup, () => measure(raw)),
							);
							if (delta.length) throw new Error(delta.join(", "));
						} catch (restore) {
							throw new CommandError(
								"DISPLAY_ROLLBACK_FAILED",
								t("browser.environment.couldNotRestoreDisplayCheckViewport", {
									value: String(error),
									value2: String(restore),
								}),
							);
						}
						throw error;
					}
				}, signal),
			networkStatus: () => {
				connected(target);
				if (target.networkUnknown)
					throw new CommandError(
						"NETWORK_UNKNOWN",
						t("browser.environment.reapplyNetworkSettingsBeforeCheckingStatus"),
					);
				return { offline: this.offline, limit: target.limit };
			},
			throttle: async (limit?: Throttle) => {
				await this.changeNetwork([target], this.offline, () => limit, signal);
				target.limit = limit;
			},
		};
	}
}

export type PageEnvironment = ReturnType<BrowserEnvironment["forPage"]>;
