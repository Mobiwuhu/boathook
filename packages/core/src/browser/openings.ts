import type { CDPSession, Page } from "playwright";
import type { PageDownloads } from "./downloads.ts";

// Chrome's userGesture bit survives timers. A popup from an earlier click can
// arrive while the next locator is still waiting for its button to be enabled.
// Watch the actual trusted input in an isolated world on the existing session.
// No DOM content, selector, or application global crosses the binding.
export async function watchActivation(
	client: CDPSession,
	source: { openings?: Openings; downloads: PageDownloads },
) {
	const worldName = "boathook.activation";
	const name = "boathookClick";
	await client.send("Page.enable");
	await client.send("Runtime.addBinding", {
		name,
		executionContextName: worldName,
	});
	client.on("Runtime.bindingCalled", (event) => {
		if (event.name !== name) return;
		source.openings?.clicked();
		source.downloads.clicked();
	});
	client.on("Page.windowOpen", ({ userGesture }) =>
		source.openings?.intent(userGesture),
	);
	await client.send("Page.addScriptToEvaluateOnNewDocument", {
		worldName,
		runImmediately: true,
		source: /* i18n-technical: Machine-readable syntax or value */ `const activated = event => { if (event.isTrusted) ${name}(''); };
			addEventListener('click', activated, true);
			addEventListener('auxclick', event => { if (event.button === 1) activated(event); }, true);`,
	});
}

// Chrome reports the intent before click resolves, but Patchright can publish
// the Page later, even before its first navigation has committed. Only wait
// when Chrome actually announced a window. No click polling or focus changes.
export class Openings {
	private clicks = 0;
	private intents = 0;
	private gesture = false;
	private readonly candidates: string[] = [];
	private readonly settled = Promise.withResolvers<string | undefined>();
	private cleanup?: () => void;

	clicked(): void {
		this.clicks++;
	}

	intent(userGesture: boolean): void {
		if (!this.clicks) return;
		this.intents++;
		this.gesture = userGesture;
		if (this.candidates.length > 0 && this.intents > 1)
			this.settled.resolve(undefined);
	}

	opened(id: string, page: Page, prepared: Promise<void>): void {
		if (!this.intents) return;
		this.candidates.push(id);
		if (this.candidates.length !== 1 || this.intents !== 1 || !this.gesture) {
			this.settled.resolve(undefined);
			return;
		}
		let ready = false;
		const check = () => {
			if (ready && page.url()) this.settled.resolve(id);
		};
		const ignore = () => this.settled.resolve(undefined);
		page.on("framenavigated", check);
		page.once("close", ignore);
		this.cleanup = () => {
			page.off("framenavigated", check);
			page.off("close", ignore);
		};
		void prepared.then(() => {
			ready = true;
			check();
		}, ignore);
	}

	async finish(signal: AbortSignal, deadline?: number) {
		if (this.intents === 0) return;
		const budget = Math.min(
			1000,
			deadline === undefined ? Infinity : deadline - performance.now() - 50,
		);
		const stop = () => this.settled.resolve(undefined);
		let candidate: string | undefined;
		if (!signal.aborted && budget > 0) {
			const timer = setTimeout(stop, budget);
			signal.addEventListener("abort", stop, { once: true });
			try {
				candidate = await this.settled.promise;
			} finally {
				clearTimeout(timer);
				signal.removeEventListener("abort", stop);
			}
		}
		return {
			openedTabIds: this.candidates.slice(),
			candidate:
				this.clicks === 1 &&
				this.intents === 1 &&
				this.candidates.length === 1 &&
				this.gesture
					? candidate
					: undefined,
		};
	}

	dispose(): void {
		this.cleanup?.();
	}
}
