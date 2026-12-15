import { CommandError } from "@boathook/plugin-sdk";
import type { BrowserContext, CDPSession, Frame, Page } from "playwright";

import { type CaptureOptions, PageImages } from "./capture.ts";
import {
	applyMedia,
	type ColorScheme,
	type Display,
	desktop,
	differences,
	type Media,
	measure,
	measureMedia,
	PageDisplay,
	prepareDisplay,
} from "./display.ts";
import {
	applyGeolocation,
	type GeoLocation,
	type GeoSetting,
	LocationPermissions,
} from "./geolocation.ts";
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
	media: Media;
	geo?: GeoSetting;
	detachGeo?: () => void;
	disconnected: boolean;
	networkUnknown: boolean;
	keepMode: KeepMode | "unknown";
	limit?: Throttle;
};

function connected(target: Attached) {
	if (target.disconnected)
		throw new CommandError(
			"ENVIRONMENT_DISCONNECTED",
			"Chrome detached the page connection. Reopen the tab before using emulation.",
		);
	return target.client;
}

async function network(
	target: Attached,
	offline: boolean,
	limit: Throttle | undefined,
) {
	await connected(target).send("Network.emulateNetworkConditions", {
		offline,
		downloadThroughput: limit?.download ?? -1,
		uploadThroughput: limit?.upload ?? -1,
		latency: limit?.latency ?? 0,
	});
	connected(target);
	target.networkUnknown = false;
}

// A managed Page owns its CDP session. Commands only borrow the settings for
// their admitted page. The session scheduler admits shared changes exclusively.
export class BrowserEnvironment {
	private readonly pages = new Map<Page, Attached>();
	private offline = false;
	private readonly initial: Display;
	private defaults: Display;
	private readonly initialMedia: Media;
	private mediaDefaults: Media;
	private readonly locationPermissions: LocationPermissions;
	constructor(
		private readonly opts?: StealthOpts,
		options: {
			context?: BrowserContext;
			userAgent?: string;
			colorScheme?: ColorScheme;
			error?: (error: unknown) => void;
		} = {},
	) {
		this.initial = this.defaults = desktop(
			undefined,
			1,
			options.userAgent ?? opts?.userAgent,
		);
		this.initialMedia = this.mediaDefaults = {
			colorScheme: options.colorScheme ?? (opts ? "dark" : undefined),
		};
		this.locationPermissions = new LocationPermissions(options.context);
		this.onError = options.error;
	}
	private readonly onError?: (error: unknown) => void;
	private pending = Promise.resolve();

	// Browser-created popups can arrive even during an exclusive command. Order
	// their initial settings with commits without waiting for navigation or hooks.
	private serialize(run: () => Promise<void>) {
		const result = this.pending.then(run);
		this.pending = result.catch(() => {});
		return result;
	}

	async attach(page: Page, client: CDPSession, managed = true) {
		const controller = new PageDisplay(client, this.initial);
		const target: Attached = {
			client,
			controller,
			images: new PageImages(controller),
			display: this.initial,
			media: this.initialMedia,
			disconnected: false,
			networkUnknown: false,
			keepMode: "throttled",
		};
		client.once("close", () => {
			target.disconnected = true;
		});
		await this.serialize(async () => {
			if (this.opts) await prepareDisplay(client);
			if (managed) {
				target.display = this.defaults;
				target.media = this.mediaDefaults;
			}
			if (this.opts || target.display !== this.initial)
				await controller.apply(target.display, this.opts);
			if (
				this.opts ||
				target.media !== this.initialMedia ||
				target.media.colorScheme
			)
				await applyMedia(client, target.media);
			if (this.offline) await network(target, true, undefined);
			connected(target);
			if (page.isClosed())
				throw new Error("Page closed during environment preparation.");
			this.pages.set(page, target);
		});
	}

	async release(page: Page) {
		const target = this.pages.get(page);
		this.pages.delete(page);
		if (!target) return;
		await this.serialize(async () => {
			target.detachGeo?.();
			if (target.geo)
				await this.locationPermissions.release(page, target.geo.origin);
		});
	}

	private async changeLocation(
		raw: Page,
		target: Attached,
		next: GeoSetting | undefined,
		signal?: AbortSignal,
	) {
		const previous = target.geo;
		if (!previous && !next) return;
		const client = connected(target);
		const acquired = next && next.origin !== previous?.origin;
		if (next && acquired)
			await this.locationPermissions.acquire(raw, client, next.origin);
		try {
			signal?.throwIfAborted();
			await applyGeolocation(client, next?.location);
			signal?.throwIfAborted();
			if (next && new URL(raw.url()).origin !== next.origin)
				throw new CommandError(
					"GEO_ORIGIN_CHANGED",
					"The tab navigated while setting geolocation.",
				);
			if (previous && previous.origin !== next?.origin)
				await this.locationPermissions.release(raw, previous.origin);
			target.geo = next;
		} catch (error) {
			const rollback = await Promise.allSettled([
				raw.isClosed()
					? undefined
					: applyGeolocation(client, previous?.location),
				next && acquired
					? this.locationPermissions.release(raw, next.origin)
					: undefined,
			]);
			const failure = rollback.find((result) => result.status === "rejected");
			if (failure)
				throw new CommandError(
					"GEO_ROLLBACK_FAILED",
					String(error) +
						" Could not restore geolocation. " +
						String(failure.reason),
				);
			throw error;
		}
		if (next && !target.detachGeo) {
			const onNavigation = (frame: Frame) => {
				if (frame !== raw.mainFrame() || !target.geo) return;
				void this.serialize(async () => {
					if (
						!raw.isClosed() &&
						target.geo &&
						new URL(raw.url()).origin !== target.geo.origin
					)
						await this.changeLocation(raw, target, undefined);
				}).catch(this.onError ?? (() => {}));
			};
			raw.on("framenavigated", onNavigation);
			target.detachGeo = () => raw.off("framenavigated", onNavigation);
		}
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
				await network(target, offline, limitFor(target));
			}
			signal?.throwIfAborted();
		} catch (error) {
			let failures = 0;
			for (const target of touched) {
				try {
					await network(target, this.offline, target.limit);
				} catch {
					target.networkUnknown = true;
					failures++;
				}
			}
			if (failures)
				throw new CommandError(
					"NETWORK_ROLLBACK_FAILED",
					`${String(error)}. Could not restore network settings on ${failures} page(s). Reapply offline mode or reopen disconnected tabs.`,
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
		});
	}

	forPage(raw: Page, signal?: AbortSignal, page = raw) {
		const target = this.pages.get(raw);
		if (!target)
			throw new CommandError("TAB_GONE", "Page environment is unavailable.");
		return {
			// Chromium pauses animation frames on hidden pages. Keep Playwright's
			// actionability checks running for the duration of input, without selecting
			// a different tab or permanently defeating Chrome's background scheduling.
			withInputFocus: async <T>(run: () => T | Promise<T>): Promise<T> => {
				if (target.keepMode === "live") return run();
				if (target.keepMode !== "throttled")
					throw new CommandError(
						"TAB_NOT_ACTIVE",
						"Use tab switch to resume this tab in front, or tab keep throttled to resume it in the background.",
						2,
					);
				const client = connected(target);
				const emulate = (enabled: boolean) =>
					client.send("Emulation.setFocusEmulationEnabled", { enabled });
				let result: T;
				let failed: CommandError | undefined;
				try {
					await emulate(true);
					signal?.throwIfAborted();
					result = await run();
				} finally {
					if (!raw.isClosed())
						await emulate(false).catch((error) => {
							if (raw.isClosed()) return;
							target.keepMode = "unknown";
							failed = new CommandError(
								"TAB_KEEP_ROLLBACK_FAILED",
								"Could not restore background scheduling after input: " +
									String(error),
							);
						});
				}
				if (failed) throw failed;
				return result;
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
						);
						target.keepMode = previous === "unknown" ? "throttled" : previous;
					} catch (restore) {
						target.keepMode = "unknown";
						throw new CommandError(
							"TAB_KEEP_ROLLBACK_FAILED",
							"Could not restore the previous Chrome tab policy: " +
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
				const actual = await measure(page);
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
						await target.controller.apply(desired, this.opts);
						const delta = differences(desired, await measure(page));
						if (delta.length)
							throw new Error(`Chrome did not apply ${delta.join(", ")}`);
						signal?.throwIfAborted();
						connected(target);
						target.display = this.defaults = desired;
					} catch (error) {
						try {
							await target.controller.apply(target.display, this.opts);
							const delta = differences(target.display, await measure(raw));
							if (delta.length) throw new Error(delta.join(", "));
						} catch (restore) {
							throw new CommandError(
								"DISPLAY_ROLLBACK_FAILED",
								`${String(error)}. Could not restore display: ${String(restore)}. Check viewport get.`,
							);
						}
						throw error;
					}
				}),
			inspectMedia: async () => ({
				applied: target.media,
				defaults: this.mediaDefaults,
				actual: await measureMedia(page),
			}),
			setMedia: (update: Media | "reset") =>
				this.serialize(async () => {
					signal?.throwIfAborted();
					const client = connected(target);
					const desired =
						update === "reset"
							? this.initialMedia
							: { ...target.media, ...update };
					try {
						await applyMedia(client, desired);
						const actual = await measureMedia(page);
						if (
							(desired.colorScheme &&
								desired.colorScheme !== "no-preference" &&
								actual.colorScheme !== desired.colorScheme) ||
							(desired.reducedMotion &&
								actual.reducedMotion !== desired.reducedMotion)
						)
							throw new Error(
								"Chrome did not apply the requested media preferences.",
							);
						signal?.throwIfAborted();
						connected(target);
						target.media = this.mediaDefaults = desired;
					} catch (error) {
						try {
							await applyMedia(client, target.media);
						} catch (restore) {
							throw new CommandError(
								"MEDIA_ROLLBACK_FAILED",
								String(error) +
									" Could not restore media preferences. " +
									String(restore),
							);
						}
						throw error;
					}
				}),
			inspectGeolocation: () =>
				target.geo && new URL(raw.url()).origin === target.geo.origin
					? target.geo
					: null,
			setGeolocation: (location?: GeoLocation) =>
				this.serialize(async () => {
					signal?.throwIfAborted();
					const current = new URL(raw.url());
					if (location && !["http:", "https:"].includes(current.protocol))
						throw new CommandError(
							"GEO_ORIGIN_REQUIRED",
							"Select a secure HTTP or HTTPS page to set geolocation.",
							2,
						);
					await this.changeLocation(
						raw,
						target,
						location ? { origin: current.origin, location } : undefined,
						signal,
					);
				}),
			networkStatus: () => {
				connected(target);
				if (target.networkUnknown)
					throw new CommandError(
						"NETWORK_UNKNOWN",
						"Reapply the network settings before checking status.",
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
