import { CommandError } from "@boathook/plugin-sdk";
import type { CDPSession, Page } from "playwright";

export type Throttle = {
	preset?: string;
	download: number;
	upload: number;
	latency: number;
};

type Attached = {
	client: CDPSession;
	disconnected: boolean;
	networkUnknown: boolean;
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
	private pending = Promise.resolve();

	// Browser-created popups can arrive even during an exclusive command. Order
	// their initial settings with commits without waiting for navigation or hooks.
	private serialize(run: () => Promise<void>) {
		const result = this.pending.then(run);
		this.pending = result.catch(() => {});
		return result;
	}

	async attach(page: Page, client: CDPSession) {
		const target: Attached = {
			client,
			disconnected: false,
			networkUnknown: false,
		};
		client.once("close", () => {
			target.disconnected = true;
		});
		await this.serialize(async () => {
			if (this.offline) await network(target, true, undefined);
			connected(target);
			if (page.isClosed())
				throw new Error("Page closed during environment preparation.");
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

	forPage(page: Page, signal?: AbortSignal) {
		const target = this.pages.get(page);
		if (!target)
			throw new CommandError("TAB_GONE", "Page environment is unavailable.");
		return {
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
