import { describe, expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { pluginError } from "@boathook/plugin-sdk";
import type { BrowserContext, Page } from "playwright";
import { ManagedTabs } from "../packages/core/src/browser/tabs.ts";
import {
	handleTab as runTabAction,
	selectTabTarget,
} from "../packages/core/src/commands/tab.ts";
import { createSessionCommands } from "../packages/core/src/daemon/commands.ts";
import type { Request } from "../packages/core/src/ipc/protocol.ts";
import { startTestServer } from "./support/session-server.ts";
import {
	sendSocketRequest,
	socketTestDirectory,
} from "./support/socket-command.ts";

function mockPage(overrides: Record<string, unknown> = {}) {
	return {
		url: mock(() => "https://example.com"),
		title: mock(() => Promise.resolve("Example Page")),
		close: mock(() => Promise.resolve()),
		bringToFront: mock(() => Promise.resolve()),
		goto: mock(() => Promise.resolve()),
		on: mock(() => {}),
		once: mock(() => {}),
		isClosed: () => false,
		opener: mock(async () => null),
		...overrides,
	} as unknown as Page;
}

async function handleTab(tabs: ManagedTabs, args: string[]) {
	const request = { cmd: "tab", args };
	try {
		return await runTabAction(tabs, request, selectTabTarget(tabs, request));
	} catch (error) {
		return pluginError(error);
	}
}

async function createTabs(
	pageCount = 1,
	{
		activeIndex = 0,
		newPage = mockPage({ url: () => "about:blank" }),
		prepare,
	}: {
		activeIndex?: number;
		newPage?: Page;
		prepare?: (page: Page) => Promise<void>;
	} = {},
) {
	const pages = Array.from({ length: pageCount }, (_, index) =>
		mockPage({
			url: () => `https://example.com/page${index + 1}`,
			title: async () => `Page ${index + 1}`,
		}),
	);
	const changed = mock(() => {});
	const tabs = new ManagedTabs(
		{
			pages: () => pages,
			on() {},
			newPage: async () => newPage,
		} as unknown as BrowserContext,
		{ attach() {}, changed, prepare, error() {} },
	);
	await tabs.restore(pages[0]);
	const active = tabs.find(activeIndex);
	if (!active) throw new Error("Missing fixture tab");
	tabs.activate(active);
	changed.mockClear();
	return { tabs, changed };
}

describe("tab command", () => {
	test("returns error when no subcommand provided", async () => {
		const { tabs } = await createTabs();
		const res = await handleTab(tabs, []);
		expect(res.ok).toBe(false);
		if (!res.ok) {
			expect(res.error).toContain("list");
			expect(res.error).toContain("new");
			expect(res.error).toContain("switch");
			expect(res.error).toContain("close");
		}
	});

	test("returns error for unknown subcommand", async () => {
		const { tabs } = await createTabs();
		const res = await handleTab(tabs, ["dance"]);
		expect(res.ok).toBe(false);
	});

	describe("list", () => {
		test("lists single tab marked as active", async () => {
			const { tabs } = await createTabs(1);
			const res = await handleTab(tabs, ["list"]);
			expect(res.ok).toBe(true);
			if (res.ok) {
				expect(res.data).toContain("[active]");
				expect(res.data).toContain("1.");
			}
		});

		test("lists multiple tabs with active marker on correct tab", async () => {
			const { tabs } = await createTabs(3, { activeIndex: 1 });

			const res = await handleTab(tabs, ["list"]);
			expect(res.ok).toBe(true);
			if (res.ok) {
				const lines = res.data.split("\n");
				expect(lines[0]).not.toContain("[active]");
				expect(lines[1]).toContain("[active]");
				expect(lines[2]).not.toContain("[active]");
			}
		});
	});

	describe("new", () => {
		test("opens a blank tab and switches to it", async () => {
			const { tabs, changed } = await createTabs();

			const res = await handleTab(tabs, ["new"]);
			expect(res.ok).toBe(true);
			if (res.ok) {
				expect(res.data).toContain("tab 2");
				expect(res.data).toContain("blank");
			}
			expect(tabs.list()).toHaveLength(2);
			expect(tabs.snapshot().activeTabIndex).toBe(1);
			expect(changed).toHaveBeenCalled();
		});

		test("opens a tab with URL and navigates", async () => {
			const newPage = mockPage();
			const { tabs } = await createTabs(1, { newPage });

			const res = await handleTab(tabs, ["new", "https://example.com/new"]);
			expect(res.ok).toBe(true);
			if (res.ok) {
				expect(res.data).toContain("tab 2");
			}
			expect(newPage.goto).toHaveBeenCalledWith("https://example.com/new", {
				waitUntil: "domcontentloaded",
				timeout: 30_000,
			});
		});
	});

	describe("switch", () => {
		test("switches to specified tab", async () => {
			const { tabs, changed } = await createTabs(3);

			const res = await handleTab(tabs, ["switch", "2"]);
			expect(res.ok).toBe(true);
			expect(tabs.snapshot().activeTabIndex).toBe(1);
			expect(changed).toHaveBeenCalled();
			if (res.ok) {
				expect(res.data).toContain("tab 2");
			}
		});

		test("returns error for out-of-range index", async () => {
			const { tabs } = await createTabs(2);

			const res = await handleTab(tabs, ["switch", "5"]);
			expect(res.ok).toBe(false);
			if (!res.ok) {
				expect(res.error).toContain("5");
				expect(res.error).toContain("1–2");
			}
		});

		test("returns error for non-numeric index", async () => {
			const { tabs } = await createTabs(2);

			const res = await handleTab(tabs, ["switch", "abc"]);
			expect(res.ok).toBe(false);
			if (!res.ok) {
				expect(res.error).toContain("Invalid tab index");
			}
		});

		test("returns error when no index provided", async () => {
			const { tabs } = await createTabs(2);

			const res = await handleTab(tabs, ["switch"]);
			expect(res.ok).toBe(false);
		});
	});

	describe("close", () => {
		test("closes the tab selected by ID while a different tab is active", async () => {
			const dir = socketTestDirectory();
			const socketPath = join(dir, "daemon.sock");
			const snapshotPage = () =>
				mockPage({
					locator: () => ({ ariaSnapshot: async () => '- button "Fixture"' }),
				});
			const first = snapshotPage();
			const second = snapshotPage();
			const { shutdown } = await startTestServer(
				{
					page: first,
					context: { newPage: async () => second } as never,
					config: null,
				},
				{ socketPath, idleTimeoutMs: 60_000 },
				async () => {},
			);
			try {
				const opened = await sendSocketRequest(socketPath, {
					cmd: "tab",
					args: ["new"],
				});
				expect(opened).toMatchObject({ ok: true });
				const {
					data: [firstTab, secondTab],
				} = await sendSocketRequest<{
					data: Array<{ tabId: string; active: boolean }>;
				}>(socketPath, { cmd: "tab", args: ["list"], json: true });
				expect(firstTab.active).toBe(false);
				expect(secondTab.active).toBe(true);

				const {
					data: { snapshotId },
				} = await sendSocketRequest<{
					data: { snapshotId: string };
				}>(socketPath, {
					cmd: "snapshot",
					args: [],
					tab: firstTab.tabId,
					json: true,
				});
				const stale = await sendSocketRequest(socketPath, {
					cmd: "tab",
					args: ["close", "2"],
					snapshotId,
				});
				expect(stale).toMatchObject({ ok: false, code: "STALE_REF" });
				const switched = await sendSocketRequest(socketPath, {
					cmd: "tab",
					args: ["switch", "1"],
					snapshotId,
				});
				expect(switched).toMatchObject({ ok: true });
				expect(first.bringToFront).not.toHaveBeenCalled();
				const switchedBack = await sendSocketRequest(socketPath, {
					cmd: "tab",
					args: ["switch"],
					tab: secondTab.tabId,
				});
				expect(switchedBack).toMatchObject({ ok: true });
				expect(second.bringToFront).not.toHaveBeenCalled();
				const conflicting = await sendSocketRequest(socketPath, {
					cmd: "tab",
					args: ["close", "2"],
					tab: firstTab.tabId,
				});
				expect(conflicting).toMatchObject({
					ok: false,
					code: "INVALID_ARGUMENTS",
				});
				expect(first.close).not.toHaveBeenCalled();
				expect(second.close).not.toHaveBeenCalled();

				const closed = await sendSocketRequest(socketPath, {
					cmd: "tab",
					args: ["close"],
					tab: firstTab.tabId,
					snapshotId,
				});
				expect(closed).toMatchObject({ ok: true });
				expect(first.close).toHaveBeenCalledTimes(1);
				expect(second.close).not.toHaveBeenCalled();
			} finally {
				await shutdown();
				await rm(dir, { recursive: true, force: true });
			}
		});

		test("closes active tab and switches to nearest", async () => {
			const { tabs, changed } = await createTabs(3, { activeIndex: 1 });

			const res = await handleTab(tabs, ["close"]);
			expect(res.ok).toBe(true);
			expect(tabs.list()).toHaveLength(2);
			expect(changed).toHaveBeenCalled();
			if (res.ok) {
				expect(res.data).toContain("Closed tab 2");
			}
		});

		test("closes tab by index", async () => {
			const { tabs } = await createTabs(3);

			const res = await handleTab(tabs, ["close", "3"]);
			expect(res.ok).toBe(true);
			expect(tabs.list()).toHaveLength(2);
		});

		test("rejects closing the last tab", async () => {
			const { tabs } = await createTabs(1);

			const res = await handleTab(tabs, ["close"]);
			expect(res.ok).toBe(false);
			if (!res.ok) {
				expect(res.error).toContain("Cannot close the only open tab");
			}
		});

		test("adjusts active index when closing tab before active", async () => {
			const { tabs } = await createTabs(3, { activeIndex: 2 });

			const res = await handleTab(tabs, ["close", "1"]);
			expect(res.ok).toBe(true);
			expect(tabs.snapshot().activeTabIndex).toBe(1);
		});

		test("closing first tab with it active switches to new tab 1", async () => {
			const { tabs } = await createTabs(2);

			const res = await handleTab(tabs, ["close", "1"]);
			expect(res.ok).toBe(true);
			expect(tabs.snapshot().activeTabIndex).toBe(0);
			expect(tabs.list()).toHaveLength(1);
		});

		test("returns error for out-of-range index", async () => {
			const { tabs } = await createTabs(2);

			const res = await handleTab(tabs, ["close", "5"]);
			expect(res.ok).toBe(false);
		});
	});
});

describe("Space closure", () => {
	test("closes the original page when a tab is recording in a replacement page", async () => {
		const original = mockPage();
		const recording = mockPage();
		const { tabs } = await createTabs(1, { newPage: original });
		await tabs.newSpace("recording");
		const space = tabs.requireSpace("recording");
		const tab = tabs.find(undefined, space);
		if (!tab) throw new Error("Missing recording tab");
		expect(tabs.replacePage(tab, recording)).toBe(true);

		await tabs.closeSpace(space);

		expect(original.close).toHaveBeenCalledTimes(1);
		expect(recording.close).toHaveBeenCalledTimes(1);
		expect(tabs.listSpaces()).toEqual([
			{ name: "default", active: true, tabCount: 1 },
		]);
	});

	async function setupSpaces(newPages: (Page | Promise<Page>)[]) {
		const first = mockPage();
		const context = Object.assign(new EventEmitter(), {
			pages: () => [first],
			async newPage() {
				const page = await newPages.shift();
				if (!page) throw new Error("Missing fixture page");
				this.emit("page", page);
				return page;
			},
		});
		const tabs = new ManagedTabs(context as unknown as BrowserContext, {
			attach() {},
			changed() {},
			error() {},
		});
		await tabs.restore(first);
		await tabs.newSpace("ai");
		return { tabs, context };
	}

	test("keeps tabs that failed to close available for retry", async () => {
		const close = mock(async () => {});
		close.mockRejectedValueOnce(new Error("close failed"));
		const surviving = mockPage({ close });
		const events = new EventEmitter();
		const other = mockPage({
			once: events.once.bind(events),
			close: mock(async () => {
				events.emit("close");
			}),
		});
		const { tabs } = await setupSpaces([other, surviving]);
		const defaultPage = tabs.find()?.page;
		const space = tabs.requireSpace("ai");
		await tabs.switchSpace(space);
		await tabs.newTab(space);
		await expect(tabs.closeSpace(space)).rejects.toThrow("close failed");
		expect(defaultPage?.bringToFront).toHaveBeenCalledTimes(2);
		expect(other.close).toHaveBeenCalledTimes(1);
		expect(tabs.listSpaces()).toEqual([
			{ name: "default", active: true, tabCount: 1 },
			{ name: "ai", active: false, tabCount: 1 },
		]);
		expect(tabs.list(space)[0]?.page).toBe(surviving);
		await tabs.closeSpace(space);
		expect(tabs.listSpaces()).toEqual([
			{ name: "default", active: true, tabCount: 1 },
		]);
	});

	test("closes a late popup with its original Space", async () => {
		const opener = Promise.withResolvers<Page>();
		const closed = Promise.withResolvers<void>();
		const opened = mockPage();
		const popup = mockPage({
			opener: () => opener.promise,
			close: async () => closed.resolve(),
		});
		const { tabs, context } = await setupSpaces([opened]);
		context.emit("page", popup);
		await tabs.closeSpace(tabs.requireSpace("ai"));
		opener.resolve(opened);
		await closed.promise;
		expect(tabs.listSpaces()).toEqual([
			{ name: "default", active: true, tabCount: 1 },
		]);
		expect(tabs.list().some(({ page }) => page === popup)).toBe(false);
	});

	test("opens one blank page when closing the active Space while switching to an empty default", async () => {
		const blank = mockPage({ url: () => "about:blank" });
		const opening = Promise.withResolvers<Page>();
		const { tabs } = await setupSpaces([
			mockPage(),
			opening.promise,
			mockPage(),
		]);
		const original = tabs.find();
		if (!original) throw new Error("Missing default tab");
		await tabs.close(original);
		const space = tabs.requireSpace("ai");
		await tabs.switchSpace(space);
		const closing = tabs.closeSpace(space);
		const switching = tabs.switchSpace(tabs.requireSpace("default"));
		opening.resolve(blank);
		await Promise.all([closing, switching]);
		expect(tabs.find()?.page).toBe(blank);
		expect(tabs.listSpaces()).toEqual([
			{ name: "default", active: true, tabCount: 1 },
		]);
	});
});

test("bound page commands and running Flows keep the original Space identity", async () => {
	const page = mockPage();
	const newPages = [mockPage(), mockPage()];
	const context = {
		pages: () => [page],
		on() {},
		newPage: async () => newPages.shift(),
	} as unknown as BrowserContext;
	const commands = createSessionCommands(
		{ sessionName: "qa", page, context, config: null },
		undefined,
		() => {},
	);
	await commands.restore();
	const execute = (request: Request) => {
		const plan = commands.plan(request);
		if ("response" in plan) return plan.response;
		return ("bind" in plan ? plan.bind() : plan).run();
	};
	const create = { cmd: "space", args: ["new", "ai"] };
	const close = { cmd: "space", args: ["close", "ai"] };
	await execute(create);
	await execute({ cmd: "space", args: ["switch", "ai"] });
	const title = { cmd: "title", args: [], space: "ai" };
	const titlePlan = commands.plan(title);
	if (!("bind" in titlePlan)) throw new Error("Missing page binding");
	const admittedTitle = titlePlan.bind();
	const runtime = commands.flowRuntime({ cmd: "flow", args: [], space: "ai" });
	await execute(close);
	await execute(create);
	expect(await admittedTitle.run()).toMatchObject({
		code: "TAB_GONE",
	});
	await expect(runtime.execute(title)).rejects.toMatchObject({
		code: "SPACE_NOT_FOUND",
	});
	expect(await execute(title)).toEqual({
		ok: true,
		data: "Example Page",
	});
});

test("creates a Space without changing the selected Space or front page", async () => {
	const opened = mockPage();
	const { tabs } = await createTabs(1, { newPage: opened });
	const previous = tabs.find()?.page;
	await tabs.newSpace("ai");
	expect(tabs.find()?.page).toBe(previous);
	expect(previous?.bringToFront).toHaveBeenCalledTimes(1);
	expect(opened.bringToFront).not.toHaveBeenCalled();
});

test("bound commands keep their tab when the Space selection changes", async () => {
	const first = mockPage({ title: async () => "First tab" });
	const second = mockPage({ title: async () => "Second tab" });
	const context = {
		pages: () => [first, second],
		on() {},
	} as unknown as BrowserContext;
	const commands = createSessionCommands(
		{ sessionName: "qa", page: first, context, config: null },
		undefined,
		() => {},
	);
	await commands.restore();
	const title = { cmd: "title", args: [] };
	const titlePlan = commands.plan(title);
	if (!("bind" in titlePlan)) throw new Error("Missing page binding");
	const waiting = titlePlan.bind();
	const chooseSecond = { cmd: "tab", args: ["switch", "2"] };
	const switchPlan = commands.plan(chooseSecond);
	if (!("run" in switchPlan)) throw new Error("Missing session operation");
	await switchPlan.run();
	expect(await waiting.run()).toMatchObject({
		data: "First tab",
	});
	expect(await titlePlan.bind().run()).toMatchObject({
		data: "Second tab",
	});
});

test("removes a new Space when preparing its page fails and closes", async () => {
	const opened = mockPage();
	const { tabs } = await createTabs(1, {
		newPage: opened,
		prepare: async (page) => {
			if (page === opened) throw new Error("could not prepare");
		},
	});
	await expect(tabs.newSpace("ai")).rejects.toThrow("could not prepare");
	expect(opened.close).toHaveBeenCalledTimes(1);
	expect(tabs.listSpaces()).toEqual([
		{ name: "default", active: true, tabCount: 1 },
	]);
});
