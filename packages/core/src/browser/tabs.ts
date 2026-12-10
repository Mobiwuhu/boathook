import type { CommandFailure } from "@boathook/plugin-sdk";
import { RingBuffer } from "@boathook/plugin-sdk/utilities";
import type { BrowserContext, Page } from "playwright";
import type { NavigationPlan } from "../session/navigation.ts";
import type { TabSnapshot } from "../session/tab-state.ts";
import { ConsoleBuffer } from "./cdp-console.ts";
import { clearRefs, createRefState, markStale, type RefState } from "./refs.ts";

export type NetworkEntry = {
	status: number;
	method: string;
	url: string;
	timestamp: number;
};

export type TabState = {
	readonly page: Page;
	consoleBuffer: ConsoleBuffer;
	networkBuffer: RingBuffer<NetworkEntry>;
	identity?: { id: string; snapshotId?: string; refs: RefState };
	selectedFrameIndex?: number;
};

export function createTabState(page: Page): TabState {
	return {
		page,
		consoleBuffer: new ConsoleBuffer(),
		networkBuffer: new RingBuffer(500),
	};
}

type TabEvents = {
	attach: (tab: TabState) => void;
	prepare?: (page: Page) => Promise<void>;
	changed: () => void;
	error: (error: unknown) => void;
};

type ManagedTab = TabState & { page: Page };
type RegisteredTab = { tab: ManagedTab; ready: Promise<void> };
type TabSelection = { tab?: string; snapshotId?: string };

export class ManagedTabs {
	private readonly tabs: ManagedTab[] = [];
	private activeTabIndex = 0;
	private readonly registered = new WeakMap<Page, RegisteredTab>();
	private readonly pendingRestoreUrls = new WeakMap<TabState, string>();
	private readonly scratch = new WeakSet<Page>();
	private readonly openingScratch = new Set<Promise<Page>>();

	constructor(
		private readonly context: BrowserContext,
		private readonly events: TabEvents,
	) {}

	list(): readonly TabState[] {
		return this.tabs.slice();
	}

	find(target: string | number = this.activeTabIndex): TabState | undefined {
		return typeof target === "number"
			? this.tabs[target]
			: this.tabs.find(({ identity }) => identity?.id === target);
	}

	resolve(
		request: TabSelection,
		tab = this.find(request.tab),
	): { ok: true; tab: TabState } | CommandFailure {
		if (!tab)
			return {
				ok: false,
				error: "找不到标签页，请用 tab list 查看。",
				code: "TAB_GONE",
				exitCode: 2,
			};
		if (request.snapshotId && request.snapshotId !== tab.identity?.snapshotId)
			return {
				ok: false,
				error: "标签页的快照已变化，请重新运行 snapshot。",
				code: "STALE_REF",
				exitCode: 2,
			};
		return { ok: true, tab };
	}

	indexOf(tab: TabState): number {
		return this.tabs.indexOf(tab);
	}

	activate(tab: TabState): number {
		const index = this.indexOf(tab);
		if (index >= 0) {
			this.activeTabIndex = index;
			this.events.changed();
		}
		return index;
	}

	async close(tab: TabState): Promise<void> {
		const { page } = tab;
		await page.close();
		if (tab.page === page) this.remove(tab);
	}

	private remove(tab: TabState): void {
		const index = this.indexOf(tab);
		if (index < 0) return;
		this.tabs.splice(index, 1);
		if (index < this.activeTabIndex) this.activeTabIndex--;
		this.activeTabIndex = Math.max(
			0,
			Math.min(this.activeTabIndex, this.tabs.length - 1),
		);
		this.events.changed();
	}

	setSnapshotId(tab: TabState, snapshotId?: string): void {
		if (tab.identity) tab.identity.snapshotId = snapshotId;
	}

	clearMemory(clearReferences: boolean): void {
		for (const tab of this.tabs) {
			tab.consoleBuffer.clear();
			tab.networkBuffer.clear();
			if (clearReferences && tab.identity) {
				clearRefs(tab.identity.refs);
				this.setSnapshotId(tab);
			}
		}
	}

	private register(page: Page, id?: string): RegisteredTab {
		const previous = this.registered.get(page);
		if (previous) {
			if (id && previous.tab.identity) previous.tab.identity.id = id;
			return previous;
		}
		const tab = createTabState(page);
		tab.identity = {
			id: id ?? `t-${crypto.randomUUID().slice(0, 8)}`,
			refs: createRefState(),
		};
		const ready = Promise.resolve().then(() => this.events.prepare?.(page));
		const entry = { tab, ready };
		this.tabs.push(tab);
		this.attach(page, entry);
		this.events.changed();
		void ready.catch((error: unknown) => {
			if (!page.isClosed()) this.events.error(error);
		});
		return entry;
	}

	private attach(page: Page, entry: RegisteredTab): void {
		const { tab } = entry;
		this.registered.set(page, entry);
		this.events.attach(tab);
		this.watchNavigation(page, tab);
		page.once("close", () => {
			this.registered.delete(page);
			if (tab.page === page) this.remove(tab);
		});
	}

	replacePage(target: TabState, page: Page): boolean {
		const tab = this.tabs[this.indexOf(target)];
		if (!tab || page.isClosed()) return false;
		const registered = this.registered.get(page);
		if (registered && registered.tab !== tab) return false;
		if (tab.page === page) return true;
		tab.page = page;
		delete tab.selectedFrameIndex;
		if (tab.identity) clearRefs(tab.identity.refs);
		this.setSnapshotId(tab);
		if (!registered) this.attach(page, { tab, ready: Promise.resolve() });
		this.events.changed();
		return true;
	}

	private async observe(page: Page): Promise<void> {
		// The page event fires before context.newPage() resolves.
		if (this.openingScratch.size > 0)
			await Promise.allSettled(this.openingScratch);
		if (!this.scratch.has(page) && !page.isClosed()) this.register(page);
	}

	async newScratchPage(): Promise<Page> {
		const opening = this.context.newPage().then(async (page) => {
			this.scratch.add(page);
			try {
				await this.events.prepare?.(page);
				return page;
			} catch (error) {
				await page.close().catch(() => {});
				throw error;
			}
		});
		this.openingScratch.add(opening);
		try {
			return await opening;
		} finally {
			this.openingScratch.delete(opening);
		}
	}

	async newTab(): Promise<TabState> {
		const page = await this.context.newPage();
		if (page.isClosed()) throw new Error("新标签页已关闭，请重新创建。");
		const { tab, ready } = this.register(page);
		try {
			await ready;
			if (page.isClosed()) throw new Error("新标签页已关闭，请重新创建。");
			return tab;
		} catch (error) {
			await page.close().catch(() => {});
			throw error;
		}
	}

	async ready(page: Page): Promise<void> {
		await this.registered.get(page)?.ready;
	}

	private watchNavigation(page: Page, tab: TabState): void {
		page.on("framenavigated", (frame) => {
			if (frame !== page.mainFrame() || tab.page !== page) return;
			markStale(tab.identity?.refs);
			this.setSnapshotId(tab);
			if (!frame.url().startsWith("chrome-error:"))
				this.pendingRestoreUrls.delete(tab);
			this.events.changed();
		});
	}

	snapshot(): TabSnapshot {
		return {
			version: 1,
			activeTabIndex: this.activeTabIndex,
			tabs: this.tabs.map((tab) => ({
				url: this.pendingRestoreUrls.get(tab) ?? tab.page.url(),
				id: tab.identity?.id,
			})),
		};
	}

	async restore(initialPage: Page, plan?: NavigationPlan): Promise<void> {
		const existing = [
			initialPage,
			...this.context.pages().filter((page) => page !== initialPage),
		];
		this.context.on("page", (page) => {
			void this.observe(page).catch(this.events.error);
		});
		if (!plan) {
			for (const page of existing) await this.register(page).ready;
			return;
		}
		const targets = [];
		for (const [index, { id, url }] of plan.tabs.entries()) {
			const page = existing[index] ?? (await this.context.newPage());
			const { tab, ready } = this.register(page, id);
			await ready;
			targets.push({ url, tab });
		}
		for (const page of existing.slice(plan.tabs.length))
			await this.observe(page);
		const activeTab = targets[plan.activeTabIndex]?.tab;
		if (activeTab) this.activate(activeTab);
		for (const { url, tab } of targets) {
			if (url === "about:blank" && tab.page.url() === url) continue;
			try {
				await tab.page.goto(url, {
					waitUntil: "domcontentloaded",
					timeout: 30_000,
				});
			} catch (error) {
				if (tab === activeTab && plan.requireActiveNavigation) throw error;
				this.pendingRestoreUrls.set(tab, url);
				this.events.error(error);
			}
		}
	}
}
