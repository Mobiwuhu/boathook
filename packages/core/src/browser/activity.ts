import { setTimeout as delay } from "node:timers/promises";
import type { Request } from "playwright";
import type { PageDiagnostics } from "./page-diagnostics.ts";

const limit = 20;
const quietMs = 100;
function describe(request: Request) {
	const url = URL.parse(request.url());
	return {
		method: request.method(),
		url: url && /^https?:$/.test(url.protocol) ? url.pathname : "(other)",
	};
}

export class PageActivity {
	private requests = 0;
	private readonly requestIds: string[] = [];
	private quietUntil = 0;
	private readonly pending = new Set<Request>();
	private readonly failed: (ReturnType<typeof describe> & {
		status?: number;
	})[] = [];
	private readonly pageErrors: string[] = [];
	private readonly popups = new Map<PageDiagnostics, PageActivity>();

	constructor(private readonly tab: PageDiagnostics) {
		tab.activity = this;
	}
	watchPopup(tab: PageDiagnostics) {
		if (!tab.activity) this.popups.set(tab, new PageActivity(tab));
	}
	forPage(tab: PageDiagnostics) {
		return tab === this.tab ? this : this.popups.get(tab);
	}
	dispose() {
		if (this.tab.activity === this) this.tab.activity = undefined;
		for (const popup of this.popups.values()) popup.dispose();
		this.popups.clear();
		this.pending.clear();
	}
	start(request: Request, id: string) {
		if (this.requestIds.length < limit) this.requestIds.push(id);
		this.requests++;
		this.pending.add(request);
	}
	finish(request: Request, failed = false) {
		if (failed) this.failure(request);
		if (this.pending.delete(request))
			this.quietUntil = performance.now() + quietMs;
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
		// The action can resolve before the browser delivers its first request.
		this.quietUntil ||= start + quietMs;
		while (true) {
			const now = performance.now();
			const wait = Math.min(
				deadline - now,
				this.pending.size ? 25 : this.quietUntil - now,
			);
			if (wait <= 0) break;
			await delay(wait, undefined, { signal });
		}
		return Math.round(performance.now() - start);
	}
	summary(waitedMs: number) {
		return {
			requests: this.requests,
			requestIds: this.requestIds.slice(),
			truncated: this.requests > this.requestIds.length,
			settled:
				this.quietUntil > 0 &&
				!this.pending.size &&
				performance.now() >= this.quietUntil,
			waitedMs,
			failed: this.failed.slice(),
			pending: Array.from(this.pending.values().take(limit), describe),
			pageErrors: this.pageErrors.slice(),
		};
	}
}
