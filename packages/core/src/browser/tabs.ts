import { CommandError, type CommandFailure } from "@boathook/plugin-sdk";
import type { BrowserContext, Frame, Page, Route } from "playwright";
import { isTabId, newTabId, parseTabName } from "../session/name.ts";
import type { NavigationPlan } from "../session/navigation.ts";
import type { SavedTab, TabSnapshot } from "../session/tab-state.ts";
import { ConsoleBuffer } from "./cdp-console.ts";
import { PageDialogs } from "./dialogs.ts";
import { PageDownloads } from "./downloads.ts";
import { Openings } from "./openings.ts";
import { PageDiagnostics } from "./page-diagnostics.ts";
import { clearRefs, createRefState, type RefState } from "./refs.ts";
import {
	createWindowPage,
	inspectPage,
	windowExists,
	windowForPage,
} from "./windows.ts";

export type NetworkEntry = {
	status: number;
	method: string;
	url: string;
	timestamp: number;
};

type InterceptRule = {
	abort?: true;
	status?: number;
	contentType?: string;
	resourceTypes?: string[];
	allowOrigin?: string;
	handler: (route: Route) => Promise<void>;
};

export type TabState = {
	readonly dialogs: PageDialogs;
	readonly downloads: PageDownloads;
	readonly identity: {
		readonly id: string;
		snapshotId?: string;
		refs: RefState;
	};
	readonly interceptState: Map<string, InterceptRule>;
	readonly consoleBuffer: ConsoleBuffer;
	readonly diagnostics: PageDiagnostics;
	name?: string;
	selectedFrame?: Frame;
	openerTabId?: string;
	openings?: Openings;
};

export type DocumentRoot = Page | Frame;

// Resolve only for DOM operations. A detached selection must never redirect a write
// to the main document. Navigation and recovery still have access to the Page.
export function documentRoot(page: Page, tab: TabState): DocumentRoot {
	const frame = tab.selectedFrame;
	if (frame?.isDetached())
		throw new CommandError(
			"FRAME_DETACHED",
			"Selected frame is detached. Use frame main or frame switch to select a live frame.",
			2,
		);
	return frame ?? page;
}

type TabEvents = {
	onPage?: (page: Page, dialogs: PageDialogs) => void;
	prepare?: (page: Page, tab?: TabState) => Promise<void>;
	beforeClose?: (page: Page) => Promise<void>;
	afterClose?: (page: Page) => void | Promise<void>;
	changed: () => void;
	error: (error: unknown) => void;
};
type RegisteredPage = {
	readonly page: Page;
	readonly tab?: TabState;
	readonly ready: Promise<void>;
	closing?: Promise<void>;
	released?: Promise<void>;
};
type CloseOptions = { reason?: string };
type TabSelection = { tab?: string; snapshotId?: string };

const tabGoneMessage = "找不到标签页，请用 tab list 查看。";
function tabGone(): CommandError {
	return new CommandError("TAB_GONE", tabGoneMessage, 2);
}

export class ManagedTabs {
	private readonly tabs: TabState[] = [];
	private activeTabId?: string;
	private selection = 0;
	private readonly pages = new Map<Page, RegisteredPage>();
	private readonly tabPages = new WeakMap<TabState, Page>();
	private readonly pendingRestoreUrls = new WeakMap<TabState, string>();
	private readonly managedWindows = new Set<number>();
	private closing = false;

	constructor(
		private readonly context: BrowserContext,
		private readonly events: TabEvents,
		private readonly headless = true,
	) {}

	list(): readonly TabState[] {
		return this.tabs.slice();
	}

	find(target?: string | number): TabState | undefined {
		const tab =
			typeof target === "number"
				? this.tabs[target]
				: this.tabs.find(
						({ identity }) => identity.id === (target ?? this.activeTabId),
					);
		return tab && this.isOpen(this.page(tab)) ? tab : undefined;
	}

	page(tab: TabState): Page {
		const page = this.tabPages.get(tab);
		if (!page) throw tabGone();
		return page;
	}

	pin(selector?: string): string | undefined {
		if (selector === undefined || isTabId(selector)) return selector;
		const tab = this.tabs.find(({ name }) => name === selector);
		if (!tab)
			throw new CommandError(
				"TAB_NOT_FOUND",
				`找不到名为 ${selector} 的标签页，请用 tab list 查看。`,
				2,
			);
		return tab.identity.id;
	}

	resolve(request: TabSelection): { ok: true; tab: TabState } | CommandFailure {
		const tab = this.find(request.tab);
		if (!tab)
			return {
				ok: false,
				error: tabGoneMessage,
				code: "TAB_GONE",
				exitCode: 2,
			};
		if (request.snapshotId && request.snapshotId !== tab.identity.snapshotId)
			return {
				ok: false,
				error: "标签页的快照已变化，请重新运行 snapshot。",
				code: "STALE_REF",
				exitCode: 2,
			};
		return { ok: true, tab };
	}

	private isOpen(page: Page): boolean {
		const entry = this.pages.get(page);
		return Boolean(
			entry && !entry.closing && !entry.released && !page.isClosed(),
		);
	}

	indexOf(tab: TabState): number {
		return this.tabs.indexOf(tab);
	}

	activate(tab: TabState): number {
		const index = this.indexOf(tab);
		if (index < 0 || !this.isOpen(this.page(tab))) throw tabGone();
		this.selection++;
		this.activeTabId = tab.identity.id;
		this.events.changed();
		return index;
	}

	async trackActivation<T extends { ok: boolean }>(
		tab: TabState,
		explicit: boolean,
		signal: AbortSignal,
		deadline: number | undefined,
		run: () => Promise<T>,
	) {
		const selection = this.selection;
		const openings = new Openings();
		tab.openings = openings;
		try {
			const value = await run();
			const result = await openings.finish(signal, deadline);
			if (!result) return { value };
			const next = result.candidate && this.find(result.candidate);
			let followed: TabState | undefined;
			if (
				next &&
				value.ok &&
				!explicit &&
				!signal.aborted &&
				this.selection === selection &&
				this.find() === tab
			) {
				this.activate(next);
				followed = next;
			}
			return {
				value,
				followed,
				opened: {
					openedTabIds: result.openedTabIds,
					activeTabId: this.find()?.identity.id,
				},
			};
		} finally {
			tab.openings = undefined;
			openings.dispose();
		}
	}

	private checkName(name: string, ownTab?: TabState): void {
		parseTabName(name);
		if (this.tabs.some((tab) => tab !== ownTab && tab.name === name))
			throw new CommandError(
				"TAB_NAME_TAKEN",
				`标签页名称 ${name} 已被占用。`,
				2,
			);
	}

	rename(tab: TabState, name: string): void {
		if (this.indexOf(tab) < 0 || !this.isOpen(this.page(tab))) throw tabGone();
		this.checkName(name, tab);
		tab.name = name;
		this.events.changed();
	}

	async newTab(name?: string): Promise<TabState> {
		if (name !== undefined) this.checkName(name);
		return this.openTab(undefined, {
			id: newTabId(),
			name,
			url: "about:blank",
		});
	}

	async newWindow(name?: string, signal?: AbortSignal) {
		if (name !== undefined) this.checkName(name);
		if (this.closing) throw tabGone();
		const { page, windowId } = await createWindowPage(this.context, signal);
		try {
			signal?.throwIfAborted();
			const tab = await this.openTab(page, {
				id: newTabId(),
				name,
				url: "about:blank",
			});
			this.managedWindows.add(windowId);
			return { tab, windowId };
		} catch (error) {
			if (!page.isClosed()) await page.close().catch(this.events.error);
			throw error;
		}
	}

	private async windowOf(tab: TabState) {
		const page = this.page(tab);
		if (!this.isOpen(page)) return;
		try {
			return await windowForPage(this.context, page);
		} catch (error) {
			if (this.isOpen(page)) throw error;
		}
	}

	async listWindows() {
		const rows = new Map<
			number,
			{
				windowId: number;
				managed: boolean;
				tabs: Array<{ tabId: string; name?: string; active: boolean }>;
			}
		>();
		const active = this.find();
		for (const { tab, windowId } of await Promise.all(
			this.list().map(async (tab) => ({
				tab,
				windowId: await this.windowOf(tab),
			})),
		)) {
			if (windowId === undefined) continue;
			const window = rows.get(windowId) ?? {
				windowId,
				managed: this.managedWindows.has(windowId),
				tabs: [],
			};
			window.tabs.push({
				tabId: tab.identity.id,
				name: tab.name,
				active: tab === active,
			});
			rows.set(windowId, window);
		}
		return [...rows.values()];
	}

	async closeWindow(windowId: number, signal?: AbortSignal) {
		if (!this.managedWindows.has(windowId))
			throw new CommandError(
				"WINDOW_NOT_MANAGED",
				"Select a window created by window new in this session.",
				2,
			);
		const closedTabIds: string[] = [];
		for (const tab of this.list()) {
			signal?.throwIfAborted();
			if ((await this.windowOf(tab)) === windowId) {
				await this.close(tab);
				closedTabIds.push(tab.identity.id);
			}
		}
		const windowClosed = !(await windowExists(this.context, windowId));
		if (windowClosed) this.managedWindows.delete(windowId);
		return { windowId, closedTabIds, windowClosed };
	}

	inspect(tab: TabState) {
		return inspectPage(this.context, this.page(tab), this.headless);
	}

	async newScratchPage(): Promise<Page> {
		return (await this.openPage()).page;
	}

	async adopt(page: Page): Promise<void> {
		if (this.pages.has(page)) return this.ready(page);
		await this.openTab(page, { id: newTabId(), url: page.url() });
	}

	private async openTab(
		page: Page | undefined,
		saved: SavedTab,
	): Promise<TabState> {
		const { tab } = await this.openPage(page, saved);
		if (tab?.identity.id !== saved.id) throw new Error("该页面已登记。");
		return tab;
	}

	private async openPage(
		page?: Page,
		saved?: SavedTab,
	): Promise<RegisteredPage> {
		if (this.closing) throw tabGone();
		page ??= await this.context.newPage();
		if (this.closing) {
			await page.close().catch(this.events.error);
			throw tabGone();
		}
		return this.prepare(this.register(page, saved));
	}

	private async prepare(entry: RegisteredPage) {
		try {
			await this.ready(entry.page);
			return entry;
		} catch (error) {
			await this.finishClose(entry).catch(this.events.error);
			throw error;
		}
	}

	async ready(page: Page): Promise<void> {
		const entry = this.pages.get(page);
		if (!entry || entry.closing || entry.released || page.isClosed())
			throw tabGone();
		await entry.ready;
		if (!this.isOpen(page)) throw tabGone();
	}

	private register(page: Page, saved?: SavedTab): RegisteredPage {
		const existing = this.pages.get(page);
		if (existing) return existing;
		if (page.context() !== this.context)
			throw new Error("无法登记其他浏览器 Context 的页面。");
		if (page.isClosed()) throw tabGone();
		const dialogs = new PageDialogs(page);
		const tab: TabState | undefined = saved && {
			downloads: new PageDownloads(page),
			dialogs,
			identity: { id: saved.id, refs: createRefState() },
			name: saved.name,
			interceptState: new Map(),
			consoleBuffer: new ConsoleBuffer(),
			diagnostics: new PageDiagnostics(),
		};
		const ready = Promise.resolve().then(() =>
			this.events.prepare?.(page, tab),
		);
		const entry = { page, tab, ready };
		this.pages.set(page, entry);
		page.once("close", () => this.release(entry));
		this.events.onPage?.(page, dialogs);
		if (tab) {
			this.tabPages.set(tab, page);
			this.tabs.push(tab);
			this.activeTabId ??= tab.identity.id;
			this.watchNavigation(tab, page);
			this.events.changed();
		}
		return entry;
	}

	private async observe(page: Page): Promise<void> {
		const opener = await page.opener();
		const parent = opener && this.pages.get(opener);
		if (!parent || this.closing || page.isClosed()) return;
		const existing = this.pages.get(page);
		const entry =
			existing ??
			this.register(
				page,
				parent.tab ? { id: newTabId(), url: page.url() } : undefined,
			);
		if (parent.tab && entry.tab) {
			entry.tab.openerTabId = parent.tab.identity.id;
			parent.tab.diagnostics.activity?.watchPopup(entry.tab.diagnostics);
			parent.tab.openings?.opened(entry.tab.identity.id, page, entry.ready);
		}
		if (!existing) await this.prepare(entry);
	}

	close(tab: TabState): Promise<void> {
		return this.closePage(this.page(tab));
	}

	async closePage(page: Page, options?: CloseOptions): Promise<void> {
		const entry = this.pages.get(page);
		if (entry) await this.finishClose(entry, options);
	}

	// Closing the last window can terminate headed Chrome before plugin teardown.
	// During session shutdown the context owns all remaining pages.
	stopRegistration(): void {
		this.closing = true;
	}

	private finishClose(
		entry: RegisteredPage,
		options?: CloseOptions,
	): Promise<void> {
		if (entry.released) return entry.released;
		entry.closing ??= Promise.resolve()
			.then(async () => {
				const { page } = entry;
				await entry.ready.catch(() => {});
				try {
					if (!page.isClosed()) await this.events.beforeClose?.(page);
				} finally {
					if (!page.isClosed()) await page.close(options);
					await this.release(entry);
				}
			})
			.finally(() => {
				entry.closing = undefined;
			});
		return entry.closing;
	}

	private release(entry: RegisteredPage): Promise<void> {
		if (entry.released) return entry.released;
		const { page, tab } = entry;
		const released = Promise.withResolvers<void>();
		entry.released = released.promise;
		try {
			released.resolve(this.events.afterClose?.(page));
		} catch (error) {
			released.reject(error);
		}
		void released.promise.then(
			() => this.pages.delete(page),
			(error: unknown) => {
				this.pages.delete(page);
				this.events.error(error);
			},
		);
		if (tab) this.remove(tab);
		return released.promise;
	}

	private remove(tab: TabState): void {
		tab.diagnostics.close();
		tab.interceptState.clear();
		// The browser has released the document contexts. Drop local references
		// without issuing further driver calls from the close event.
		tab.downloads.dispose();
		tab.selectedFrame = undefined;
		tab.identity.snapshotId = undefined;
		tab.identity.refs = createRefState();
		const index = this.indexOf(tab);
		this.tabs.splice(index, 1);
		if (tab.identity.id === this.activeTabId)
			this.activeTabId =
				this.tabs[Math.min(index, this.tabs.length - 1)]?.identity.id;
		this.events.changed();
	}

	setSnapshotId(tab: TabState, snapshotId?: string): void {
		tab.identity.snapshotId = snapshotId;
	}

	clearMemory(clearReferences: boolean): void {
		for (const tab of this.tabs) {
			tab.consoleBuffer.clear();
			tab.diagnostics.clear();
			if (clearReferences) {
				clearRefs(tab.identity.refs);
				tab.identity.refs.history.clear();
				this.setSnapshotId(tab);
			}
		}
	}

	private watchNavigation(tab: TabState, page: Page): void {
		page.on("framedetached", () => {
			tab.identity.refs.navigation++;
		});
		page.on("framenavigated", (frame) => {
			tab.identity.refs.navigation++;
			if (frame !== page.mainFrame()) return;
			if (!frame.url().startsWith("chrome-error:"))
				this.pendingRestoreUrls.delete(tab);
			this.events.changed();
		});
	}

	snapshot(): TabSnapshot {
		return {
			version: 2,
			activeTabId: this.activeTabId,
			tabs: this.tabs.map((tab) => ({
				id: tab.identity.id,
				name: tab.name,
				url: this.pendingRestoreUrls.get(tab) ?? this.page(tab).url(),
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
		if (plan?.tabs.length === 0) {
			await Promise.all(existing.map((page) => page.close()));
			return;
		}
		const targets: { url: string; tab: TabState }[] = [];
		for (const saved of plan?.tabs ?? [])
			targets.push({
				url: saved.url,
				tab: await this.openTab(existing.shift(), saved),
			});
		for (const page of existing)
			await this.openTab(page, { id: newTabId(), url: page.url() });
		if (!plan) return;
		const activeTab = this.find(plan.activeTabId);
		if (activeTab) this.activate(activeTab);
		for (const { url, tab } of targets) {
			const page = this.page(tab);
			if (url === "about:blank" && page.url() === url) continue;
			try {
				await page.goto(url, {
					waitUntil: "domcontentloaded",
					timeout: 30_000,
				});
			} catch (error) {
				if (tab === activeTab && plan.requireActiveNavigation) throw error;
				this.pendingRestoreUrls.set(tab, url);
				this.events.error(error);
			}
		}
		if (activeTab) await this.page(activeTab).bringToFront();
	}
}
