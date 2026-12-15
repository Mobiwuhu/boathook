import { setTimeout as delay } from "node:timers/promises";
import type { CDPSession, Page, Request } from "playwright";
import type { TabState } from "./tabs.ts";

const limit = 20;
function describe(request: Request) {
	const url = URL.parse(request.url());
	return {
		method: request.method(),
		url: url && /^https?:$/.test(url.protocol) ? url.pathname : "(other)",
	};
}

// Attach once to the tab's existing diagnostics. An action owns only its
// window of activity, never a cursor into the network or console history.
export function watchActivity(tab: TabState, page: Page, client?: CDPSession) {
	page.on("request", (request) => tab.activity?.start(request));
	page.on("requestfinished", (request) => tab.activity?.finish(request));
	page.on("requestfailed", (request) => tab.activity?.finish(request, true));
	if (client)
		client.on("Runtime.exceptionThrown", ({ exceptionDetails: details }) => {
			tab.activity?.error(details.exception?.description ?? details.text);
		});
	else page.on("pageerror", (error) => tab.activity?.error(String(error)));
}

export class PageActivity {
	private requests = 0;
	private lastChange = 0;
	private readonly pending = new Set<Request>();
	private readonly failed: (ReturnType<typeof describe> & {
		status?: number;
	})[] = [];
	private readonly pageErrors: string[] = [];
	private readonly popups = new Map<TabState, PageActivity>();

	constructor(private readonly tab: TabState) {
		tab.activity = this;
	}
	watchPopup(tab: TabState) {
		if (!tab.activity) this.popups.set(tab, new PageActivity(tab));
	}
	forTab(tab: TabState) {
		return tab === this.tab ? this : this.popups.get(tab);
	}
	dispose() {
		if (this.tab.activity === this) this.tab.activity = undefined;
		for (const popup of this.popups.values()) popup.dispose();
		this.popups.clear();
		this.pending.clear();
	}
	start(request: Request) {
		this.requests++;
		this.pending.add(request);
		this.lastChange = performance.now();
	}
	finish(request: Request, failed = false) {
		if (failed) this.failure(request);
		if (this.pending.delete(request)) this.lastChange = performance.now();
	}
	failure(request: Request, status?: number) {
		if (this.pending.has(request) && this.failed.length < limit)
			this.failed.push({ ...describe(request), status });
	}
	error(message: string) {
		if (this.pageErrors.length < limit)
			this.pageErrors.push(message.split("\n", 1)[0]?.slice(0, 500) ?? "Error");
	}
	async settle(signal: AbortSignal) {
		const start = performance.now();
		const deadline = start + 1500;
		// A short quiet interval catches chained fetches without waiting for
		// unrelated long-lived connections forever. A quiet action needs no delay.
		while (
			this.requests &&
			(this.pending.size || performance.now() - this.lastChange < 75)
		) {
			const left = deadline - performance.now();
			if (left <= 0) break;
			await delay(Math.min(25, left), undefined, { signal });
		}
		return Math.round(performance.now() - start);
	}
	summary(waitedMs: number) {
		return {
			requests: this.requests,
			settled:
				!this.pending.size &&
				(!this.requests || performance.now() - this.lastChange >= 75),
			waitedMs,
			failed: this.failed,
			pending: Array.from(this.pending).slice(0, limit).map(describe),
			pageErrors: this.pageErrors,
		};
	}
}
