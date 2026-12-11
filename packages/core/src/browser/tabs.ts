import { CommandError, type CommandFailure } from "@boathook/plugin-sdk";
import { RingBuffer } from "@boathook/plugin-sdk/utilities";
import type { BrowserContext, Page } from "playwright";
import type { NavigationPlan } from "../session/navigation.ts";
import {
	DEFAULT_SPACE,
	type TabGroupSnapshot,
	type TabSnapshot,
} from "../session/tab-state.ts";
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

export type TabSpace = {
	readonly name: string;
	tabs: ManagedTab[];
	activeTabIndex: number;
	openingTab?: Promise<ManagedTab>;
};
type ManagedTab = TabState & {
	page: Page;
	space: TabSpace;
	originalPage?: Page;
};
type RegisteredTab = { tab: ManagedTab; ready: Promise<void> };
type TabSelection = { tab?: string; snapshotId?: string };

function createSpace(name: string): TabSpace {
	return { name, tabs: [], activeTabIndex: 0 };
}

export class ManagedTabs {
	private readonly defaultSpace = createSpace(DEFAULT_SPACE);
	private readonly spaces = new Map([[DEFAULT_SPACE, this.defaultSpace]]);
	private activeSpace = this.defaultSpace;
	private readonly registered = new WeakMap<Page, RegisteredTab>();
	private readonly pendingRestoreUrls = new WeakMap<TabState, string>();
	private readonly scratch = new WeakSet<Page>();
	private readonly opening = new Set<Promise<unknown>>();

	constructor(
		private readonly context: BrowserContext,
		private readonly events: TabEvents,
	) {}

	list(space = this.activeSpace): readonly TabState[] {
		return space.tabs.slice();
	}

	find(
		target?: string | number,
		space = this.activeSpace,
	): TabState | undefined {
		return typeof target === "string"
			? space.tabs.find(({ identity }) => identity?.id === target)
			: space.tabs[target ?? space.activeTabIndex];
	}

	listSpaces() {
		return Array.from(this.spaces.values(), (space) => ({
			name: space.name,
			active: space === this.activeSpace,
			tabCount: space.tabs.length,
		}));
	}

	private spaceNotFound(name: string): CommandError {
		return new CommandError(
			"SPACE_NOT_FOUND",
			`找不到 Space ${name}。可用 Space：${[...this.spaces.keys()].join(", ")}。`,
		);
	}

	requireSpace(name: string): TabSpace {
		const space = this.spaces.get(name);
		if (!space) throw this.spaceNotFound(name);
		return space;
	}

	assertSpaceOpen(space: TabSpace): void {
		if (this.spaces.get(space.name) !== space)
			throw new CommandError(
				"SPACE_NOT_FOUND",
				`命令选定的 Space ${space.name} 已关闭，请重新选择。`,
			);
	}

	selectSpace(name?: string, tabId?: string): TabSpace {
		const explicit = name === undefined ? undefined : this.requireSpace(name);
		if (tabId !== undefined) {
			for (const space of this.spaces.values()) {
				if (!this.find(tabId, space)) continue;
				if (explicit && explicit !== space)
					throw new CommandError(
						"SPACE_TAB_MISMATCH",
						`标签页 ${tabId} 属于 Space ${space.name}。请选择该 Space，或只用 --tab。`,
					);
				return space;
			}
		}
		return explicit ?? this.activeSpace;
	}

	async newSpace(name: string): Promise<void> {
		if (name === DEFAULT_SPACE)
			throw new CommandError("SPACE_RESERVED", "default 是保留 Space。");
		if (this.spaces.has(name))
			throw new CommandError(
				"SPACE_EXISTS",
				`Space ${name} 已存在。请用 space switch ${name} 切换。`,
			);
		const previousPage = this.find()?.page;
		const space = createSpace(name);
		this.spaces.set(name, space);
		try {
			await this.openTab(space);
		} catch (error) {
			if (space.tabs.length === 0) this.spaces.delete(name);
			this.events.changed();
			throw error;
		}
		await this.bringToFront(previousPage);
	}

	async switchSpace(space: TabSpace): Promise<void> {
		this.assertSpaceOpen(space);
		await this.focus(await this.selectedOrOpenTab(space));
		this.activeSpace = space;
		this.events.changed();
	}

	async closeSpace(space: TabSpace): Promise<void> {
		this.assertSpaceOpen(space);
		if (space === this.defaultSpace)
			throw new CommandError(
				"SPACE_RESERVED",
				"default 是保留 Space，无法关闭。",
			);
		if (space === this.activeSpace) {
			this.activeSpace = this.defaultSpace;
			this.events.changed();
			await this.selectedOrOpenTab(this.defaultSpace).catch(this.events.error);
			if (this.activeSpace === this.defaultSpace)
				await this.bringToFront(this.find()?.page);
		}
		const results = await Promise.allSettled(
			this.list(space).map((tab) => this.close(tab)),
		);
		for (const result of results) {
			if (result.status === "rejected") throw result.reason;
		}
		if (space.tabs.length > 0)
			throw new CommandError(
				"SPACE_BUSY",
				`Space ${space.name} 仍有标签页，请重试 space close ${space.name}。`,
			);
		this.spaces.delete(space.name);
		this.events.changed();
	}

	resolve(
		request: TabSelection,
		space = this.activeSpace,
		tab = this.find(request.tab, space),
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
		const managed = this.managedTab(tab);
		return managed?.space.tabs.indexOf(managed) ?? -1;
	}

	tabCountFor(tab: TabState): number {
		return this.managedTab(tab)?.space.tabs.length ?? 0;
	}

	private managedTab(tab: TabState): ManagedTab | undefined {
		const managed = this.registered.get(tab.page)?.tab;
		return managed === tab ? managed : undefined;
	}

	activate(tab: TabState): number {
		const managed = this.managedTab(tab);
		if (!managed) return -1;
		const index = managed.space.tabs.indexOf(managed);
		if (index >= 0) {
			managed.space.activeTabIndex = index;
			this.events.changed();
		}
		return index;
	}

	async focus(tab: TabState): Promise<number> {
		await this.ready(tab.page);
		await tab.page.bringToFront();
		const index = this.activate(tab);
		if (index < 0)
			throw new CommandError("TAB_GONE", "标签页已关闭，请重新选择。");
		return index;
	}

	async close(tab: TabState): Promise<void> {
		const managed = this.managedTab(tab);
		if (!managed) return;
		const { page, originalPage } = managed;
		if (originalPage && !originalPage.isClosed()) await originalPage.close();
		await page.close();
		if (tab.page === page) this.remove(managed);
	}

	private remove(tab: ManagedTab): void {
		const { space } = tab;
		const index = space.tabs.indexOf(tab);
		if (index < 0) return;
		space.tabs.splice(index, 1);
		if (index < space.activeTabIndex) space.activeTabIndex--;
		space.activeTabIndex = Math.max(
			0,
			Math.min(space.activeTabIndex, space.tabs.length - 1),
		);
		this.events.changed();
	}

	setSnapshotId(tab: TabState, snapshotId?: string): void {
		if (tab.identity) tab.identity.snapshotId = snapshotId;
	}

	clearMemory(clearReferences: boolean): void {
		for (const { tabs } of this.spaces.values()) {
			for (const tab of tabs) {
				tab.consoleBuffer.clear();
				tab.networkBuffer.clear();
				if (clearReferences && tab.identity) {
					clearRefs(tab.identity.refs);
					this.setSnapshotId(tab);
				}
			}
		}
	}

	private register(page: Page, space: TabSpace, id?: string): RegisteredTab {
		const previous = this.registered.get(page);
		if (previous) return previous;
		const tab = { ...createTabState(page), space };
		tab.identity = {
			id: id ?? `t-${crypto.randomUUID().slice(0, 8)}`,
			refs: createRefState(),
		};
		const ready = Promise.resolve().then(() => this.events.prepare?.(page));
		const entry = { tab, ready };
		space.tabs.push(tab);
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
		const tab = this.managedTab(target);
		if (!tab || !tab.space.tabs.includes(tab) || page.isClosed()) return false;
		const registered = this.registered.get(page);
		if (registered && registered.tab !== tab) return false;
		if (tab.page === page) return true;
		if (registered) delete tab.originalPage;
		else tab.originalPage = tab.page;
		tab.page = page;
		delete tab.selectedFrameIndex;
		if (tab.identity) clearRefs(tab.identity.refs);
		this.setSnapshotId(tab);
		if (!registered) this.attach(page, { tab, ready: Promise.resolve() });
		this.events.changed();
		return true;
	}

	private async observe(page: Page): Promise<void> {
		const spaceAtOpen = this.activeSpace;
		// Explicitly opened pages get their owner before the page event registers them.
		if (this.opening.size > 0) await Promise.allSettled(this.opening);
		if (this.scratch.has(page) || this.registered.has(page) || page.isClosed())
			return;
		const opener = await page.opener();
		const space =
			(opener && this.registered.get(opener)?.tab.space) || spaceAtOpen;
		if (!page.isClosed())
			this.register(
				page,
				this.spaces.get(space.name) === space ? space : this.activeSpace,
			);
	}

	private async openPage<Result>(
		accept: (page: Page) => Result,
	): Promise<Result> {
		const opening = Promise.resolve().then(async () =>
			accept(await this.context.newPage()),
		);
		this.opening.add(opening);
		try {
			return await opening;
		} finally {
			this.opening.delete(opening);
		}
	}

	async newScratchPage(): Promise<Page> {
		const page = await this.openPage((opened) => {
			this.scratch.add(opened);
			return opened;
		});
		try {
			await this.events.prepare?.(page);
			return page;
		} catch (error) {
			await page.close().catch(() => {});
			throw error;
		}
	}

	newTab(space = this.activeSpace): Promise<TabState> {
		return space.tabs.length
			? this.openTab(space)
			: this.selectedOrOpenTab(space);
	}

	private async selectedOrOpenTab(space: TabSpace): Promise<ManagedTab> {
		const tab = space.tabs[space.activeTabIndex];
		if (tab) return tab;
		space.openingTab ??= this.openTab(space).finally(() => {
			delete space.openingTab;
		});
		return space.openingTab;
	}

	private async bringToFront(page?: Page): Promise<void> {
		if (page && !page.isClosed())
			await page.bringToFront().catch(this.events.error);
	}

	private async openTab(space: TabSpace, id?: string): Promise<ManagedTab> {
		const { tab, ready } = await this.openPage((page) => {
			if (page.isClosed()) throw new Error("新标签页已关闭，请重新创建。");
			return this.register(page, space, id);
		});
		const { page } = tab;
		try {
			await ready;
			if (page.isClosed()) throw new Error("新标签页已关闭，请重新创建。");
			return tab;
		} catch (error) {
			await this.close(tab).catch(() => {});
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
		const group = ({ activeTabIndex, tabs }: TabSpace): TabGroupSnapshot => ({
			activeTabIndex,
			tabs: tabs.map((tab) => ({
				url: this.pendingRestoreUrls.get(tab) ?? tab.page.url(),
				id: tab.identity?.id,
			})),
		});
		return {
			version: 1,
			...group(this.defaultSpace),
			activeSpace: this.activeSpace.name,
			spaces: Array.from(this.spaces.values())
				.filter((space) => space !== this.defaultSpace)
				.map((space) => ({ name: space.name, ...group(space) })),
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
			for (const page of existing)
				await this.register(page, this.defaultSpace).ready;
			return;
		}
		const targets: { url: string; tab: ManagedTab }[] = [];
		for (const saved of [{ name: DEFAULT_SPACE, ...plan }, ...plan.spaces]) {
			const space =
				saved.name === DEFAULT_SPACE
					? this.defaultSpace
					: createSpace(saved.name);
			this.spaces.set(space.name, space);
			for (const [index, { id, url }] of saved.tabs.entries()) {
				const page = existing.shift();
				let tab: ManagedTab;
				if (page) {
					const entry = this.register(page, space, id);
					await entry.ready;
					tab = entry.tab;
				} else tab = await this.openTab(space, id);
				targets.push({ url, tab });
				if (index === saved.activeTabIndex)
					space.activeTabIndex = Math.max(0, space.tabs.indexOf(tab));
			}
		}
		for (const page of existing)
			await this.register(page, this.defaultSpace).ready;
		this.activeSpace = this.requireSpace(plan.activeSpace);
		const activeTab = this.find();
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
		await this.find()?.page.bringToFront();
	}
}
