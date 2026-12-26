import { describe, expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { pluginError } from "@boathook/plugin-sdk";
import type { BrowserContext, Page } from "playwright";
import { ManagedTabs } from "../packages/core/src/browser/tabs.ts";
import type { ContextInvocation } from "../packages/core/src/commands/definitions/definition.ts";
import { listTabs, tabCommands } from "../packages/core/src/commands/tab.ts";
import { Operation } from "../packages/core/src/runtime/operation.ts";
import { prepareCli } from "./support/commands.ts";
import { documentFixture } from "./support/refs.ts";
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
		off: mock(() => {}),
		once: mock(() => {}),
		isClosed: () => false,
		opener: mock(async () => null),
		...overrides,
	} as unknown as Page;
}

async function handleTab(
	tabs: ManagedTabs,
	args: string[],
	tab?: string,
	options: { json?: boolean; signal?: AbortSignal } = {},
) {
	try {
		const [action, ...argv] = args;
		const command = tabCommands.actions[action];
		if (!command || !("prepare" in command)) throw new Error(tabCommands.usage);
		const prepared = prepareCli(command, `tab ${action}`, argv, { tab });
		if (!prepared.ok) return prepared;
		if (!("run" in prepared)) throw new Error(tabCommands.usage);
		const tabPage = tabs.page.bind(tabs);
		return await prepared.run({
			request: {
				cmd: "tab",
				args: argv,
				tab: tabs.pin(tab),
				json: options.json,
			},
			signal: options.signal,
			listTabs: () => listTabs(tabs, !!options.json),
			withContext: (
				run: (
					context: Pick<ContextInvocation, "tabs" | "tabPage" | "resumeTab">,
				) => unknown,
			) => run({ tabs, tabPage, resumeTab: async () => {} }),
		} as never);
	} catch (error) {
		return pluginError(error);
	}
}

async function createTabs(
	pageCount = 1,
	{
		activeIndex = 0,
		newPage,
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
	const context = {
		pages: () => pages,
		on() {},
		newPage: mock(async () =>
			withContext(newPage ?? mockPage({ url: () => "about:blank" })),
		),
	} as unknown as BrowserContext;
	function withContext(page: Page) {
		page.context = () => context;
		return page;
	}
	for (const page of pages) withContext(page);
	const tabs = new ManagedTabs(context, {
		changed,
		prepare,
		error() {},
	});
	await tabs.restore(pages[0]);
	const active = tabs.find(activeIndex);
	if (!active) throw new Error("Missing fixture tab");
	tabs.activate(active);
	changed.mockClear();
	return { tabs, changed, context };
}

describe("tab command", () => {
	test("a late newPage cannot reclaim a name or change the current tab after cancellation", async () => {
		const { tabs, context } = await createTabs();
		const late = mockPage({ context: () => context });
		const reply = Promise.withResolvers<Page>();
		const stop = new AbortController();
		const original = context.newPage;
		context.newPage = () => {
			context.newPage = original;
			return reply.promise;
		};
		const work = handleTab(tabs, ["new", "--name", "temp"], undefined, {
			signal: stop.signal,
		});
		await Bun.sleep(0);
		stop.abort(new Error("expired"));
		try {
			expect((await work).ok).toBe(false);
			expect((await handleTab(tabs, ["new", "--name", "temp"])).ok).toBe(true);
		} finally {
			reply.resolve(late);
			await Bun.sleep(0);
		}
		expect(late.close).toHaveBeenCalledTimes(1);
		expect(tabs.list()).toHaveLength(2);
		expect(tabs.find()?.name).toBe("temp");
	}, 1500);

	test("a stalled close remains bound to the old page while another tab can be selected", async () => {
		const { tabs } = await createTabs(3);
		const [first, second, third] = tabs.list();
		if (!first || !second || !third) throw Error("missing tabs");
		const close = Promise.withResolvers<void>();
		tabs.page(first).close = () => close.promise;
		const stop = new AbortController();
		const work = handleTab(tabs, ["close"], undefined, { signal: stop.signal });
		await Bun.sleep(0);
		stop.abort(new Error("expired"));
		try {
			expect((await work).ok).toBe(false);
			expect(tabs.find(first.identity.id)).toBeUndefined();
			tabs.activate(third);
		} finally {
			close.resolve();
			await Bun.sleep(0);
		}
		expect(tabs.find()).toBe(third);
		expect(tabs.list()).toEqual([second, third]);
	}, 1500);
	for (const scenario of [
		"unique",
		"pinned",
		"reselected",
		"cancelled",
		"not ready",
		"failed preparation",
		"background",
		"closed",
		"failed action",
		"two popups",
	]) {
		test(`popup selection: ${scenario}`, async () => {
			const { tabs } = await createTabs(3);
			const [source, child, other] = tabs.list();
			const signal = new AbortController();
			const events = new EventEmitter();
			const page = mockPage({
				on: events.on.bind(events),
				once: events.once.bind(events),
				off: events.off.bind(events),
			});
			const prepare = Promise.withResolvers<void>();
			const { opened } = await tabs.trackActivation(
				source,
				scenario === "pinned",
				signal.signal,
				scenario === "not ready" ? performance.now() : undefined,
				async () => {
					const openings = source.openings;
					if (!openings) throw new Error("No active input");
					openings.clicked();
					openings.intent(scenario !== "background");
					openings.opened(child.identity.id, page, prepare.promise);
					if (scenario === "reselected") {
						tabs.activate(other);
						tabs.activate(source);
					}
					if (scenario === "cancelled") signal.abort();
					if (scenario === "closed") await tabs.close(child);
					if (scenario === "two popups") {
						openings.intent(true);
						openings.opened(other.identity.id, page, Promise.resolve());
					}
					if (scenario === "failed preparation")
						prepare.reject(new Error("fixture"));
					else if (scenario !== "not ready") prepare.resolve();
					return { ok: scenario !== "failed action" };
				},
			);
			prepare.resolve();
			const expected = scenario === "unique" ? child : source;
			expect(opened?.activeTabId).toBe(expected.identity.id);
			expect(opened?.openedTabIds).toEqual(
				scenario === "two popups"
					? [child.identity.id, other.identity.id]
					: [child.identity.id],
			);
			expect(tabs.find()).toBe(expected);
			expect(source.openings).toBeUndefined();
			expect(events.eventNames()).toEqual([]);
			expect(tabs.page(child).bringToFront).not.toHaveBeenCalled();
		});
	}
	test("a failed click cannot leave an opener for an unrelated page", async () => {
		const { tabs } = await createTabs();
		const [source] = tabs.list();
		await expect(
			tabs.trackActivation(
				source,
				false,
				new AbortController().signal,
				undefined,
				async () => {
					throw new Error("click failure");
				},
			),
		).rejects.toThrow("click failure");
		expect(source.openings).toBeUndefined();
	});
	test("closing a tab retires the selected frame and published document handles", async () => {
		const { tabs } = await createTabs(2);
		const tab = tabs.find();
		if (!tab) throw new Error("missing tab");
		tab.selectedFrame = {} as never;
		tab.identity.refs.snapshotId = "s-test";
		const refs = tab.identity.refs;
		refs.documents.push(documentFixture() as never);
		await tabs.close(tab);
		expect(tab.selectedFrame).toBeUndefined();
		expect(tab.identity.refs.snapshotId).toBeUndefined();
		expect(tab.identity.refs).not.toBe(refs);
		expect(tab.identity.refs.documents).toHaveLength(0);
		expect(tabs.find()?.identity.id).not.toBe(tab.identity.id);
	});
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
		test("reads local metadata even when the renderer cannot return a title", async () => {
			const { tabs } = await createTabs(2);
			const [a, b] = tabs.list();
			const title = mock(() => new Promise<string>(() => {}));
			tabs.page(a).title = title;
			b.title = "cached";
			const response = await handleTab(tabs, ["list"], undefined, {
				json: true,
			});
			expect(response).toMatchObject({
				ok: true,
				data: [{ title: null }, { title: "cached" }],
			});
			expect(title).not.toHaveBeenCalled();
		});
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
				if (typeof res.data !== "string")
					throw new Error("Expected tab list text");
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
			expect(tabs.snapshot().activeTabId).toBe(tabs.find(1)?.identity.id);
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

			const res = await handleTab(tabs, ["switch"], tabs.find(1)?.identity.id);
			expect(res.ok).toBe(true);
			expect(tabs.snapshot().activeTabId).toBe(tabs.find(1)?.identity.id);
			expect(changed).toHaveBeenCalled();
			if (res.ok) {
				expect(res.data).toContain("tab 2");
			}
		});

		test("reports the selected identity after bringing it to the foreground", async () => {
			const { tabs } = await createTabs(2);
			const target = tabs.find(1);
			if (!target) throw new Error("missing target tab");
			tabs.rename(target, "docs");
			const tabId = target.identity.id;
			expect(
				await handleTab(tabs, ["switch"], "docs", { json: true }),
			).toMatchObject({
				ok: true,
				format: "json",
				data: {
					tabId,
					activeTabId: tabId,
					index: 2,
					name: "docs",
					title: "Page 2",
					url: "https://example.com/page2",
				},
			});
			expect(tabs.find()).toBe(target);
			expect(tabs.page(target).bringToFront).toHaveBeenCalledTimes(1);
		});

		test("commits the new selection only after Chrome accepts the switch", async () => {
			const { tabs, changed } = await createTabs(2);
			const original = tabs.find();
			const target = tabs.find(1);
			if (!target) throw new Error("missing target tab");
			tabs.page(target).bringToFront = async () => {
				expect(tabs.find()).toBe(original);
				throw new Error("Cannot activate target");
			};
			expect(
				await handleTab(tabs, ["switch"], target.identity.id),
			).toMatchObject({ ok: false, error: "Cannot activate target" });
			expect(tabs.find()).toBe(original);
			expect(changed).not.toHaveBeenCalled();
		});

		test("cancelling while the switch reads the target does not update selection", async () => {
			const { tabs } = await createTabs(2);
			const original = tabs.find();
			const target = tabs.find(1);
			if (!target) throw new Error("missing target tab");
			const controller = new AbortController();
			const entered = Promise.withResolvers<void>();
			const title = Promise.withResolvers<string>();
			tabs.page(target).title = () => {
				entered.resolve();
				return title.promise;
			};
			const switchTab = handleTab(tabs, ["switch"], target.identity.id, {
				signal: controller.signal,
			});
			await entered.promise;
			controller.abort(new Error("Cancelled switch"));
			title.resolve("Page 2");
			expect(await switchTab).toMatchObject({
				ok: false,
				error: "Cancelled switch",
			});
			expect(tabs.page(target).bringToFront).not.toHaveBeenCalled();
			expect(tabs.find()).toBe(original);
		});

		test("returns error for out-of-range index", async () => {
			const { tabs } = await createTabs(2);

			const res = await handleTab(tabs, ["switch", "5"]);
			expect(res.ok).toBe(false);
			if (!res.ok) {
				expect(res.error).toContain("tab switch");
			}
		});

		test("returns error for non-numeric index", async () => {
			const { tabs } = await createTabs(2);

			const res = await handleTab(tabs, ["switch", "abc"]);
			expect(res.ok).toBe(false);
			if (!res.ok) {
				expect(res.error).toContain("tab switch");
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
					evaluate: async () => false,
					evaluateHandle: async () => documentFixture(),
					locator: () => ({
						ariaSnapshotJSON: async () => [{ role: "button", name: "Fixture" }],
						evaluateAll: async () => -1,
					}),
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
					args: ["close"],
					tab: secondTab.tabId,
					snapshotId,
				});
				expect(stale).toMatchObject({ ok: false, code: "STALE_REF" });
				const switched = await sendSocketRequest(socketPath, {
					cmd: "tab",
					args: ["switch"],
					tab: firstTab.tabId,
					snapshotId,
				});
				expect(switched).toMatchObject({ ok: true });
				expect(first.bringToFront).toHaveBeenCalledTimes(1);
				const switchedBack = await sendSocketRequest(socketPath, {
					cmd: "tab",
					args: ["switch"],
					tab: secondTab.tabId,
				});
				expect(switchedBack).toMatchObject({ ok: true });
				expect(second.bringToFront).toHaveBeenCalledTimes(1);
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

		test("closes tab by ID", async () => {
			const { tabs } = await createTabs(3);

			const res = await handleTab(tabs, ["close"], tabs.find(2)?.identity.id);
			expect(res.ok).toBe(true);
			expect(tabs.list()).toHaveLength(2);
		});

		test("leaves the session with no current tab after closing the last one", async () => {
			const { tabs } = await createTabs(1);

			const res = await handleTab(tabs, ["close"]);
			expect(res).toEqual({ ok: true, data: "Closed tab 1." });
			expect(tabs.list()).toHaveLength(0);
			expect(tabs.snapshot().activeTabId).toBeUndefined();
			expect(tabs.resolve({})).toMatchObject({ ok: false, code: "TAB_GONE" });
		});

		test("adjusts active index when closing tab before active", async () => {
			const { tabs } = await createTabs(3, { activeIndex: 2 });

			const res = await handleTab(tabs, ["close"], tabs.find(0)?.identity.id);
			expect(res.ok).toBe(true);
			expect(tabs.snapshot().activeTabId).toBe(tabs.find(1)?.identity.id);
		});

		test("closing first tab with it active switches to new tab 1", async () => {
			const { tabs } = await createTabs(2);

			const res = await handleTab(tabs, ["close"], tabs.find(0)?.identity.id);
			expect(res.ok).toBe(true);
			expect(tabs.snapshot().activeTabId).toBe(tabs.find(0)?.identity.id);
			expect(tabs.list()).toHaveLength(1);
		});

		test("returns error for out-of-range index", async () => {
			const { tabs } = await createTabs(2);

			const res = await handleTab(tabs, ["close", "5"]);
			expect(res.ok).toBe(false);
		});
	});
});

describe("named tab registration", () => {
	test("a pinned ID survives renaming and expires when the tab closes", async () => {
		const { tabs } = await createTabs();
		expect(await handleTab(tabs, ["new", "--name", "codem"])).toMatchObject({
			ok: true,
		});
		const original = tabs.find();
		if (!original) throw new Error("No tab was created");
		const pinned = tabs.pin("codem");
		expect(await handleTab(tabs, ["rename", "chat"], "codem")).toMatchObject({
			ok: true,
		});
		expect(tabs.resolve({ tab: pinned })).toEqual({ ok: true, tab: original });
		expect(tabs.pin("chat")).toBe(pinned);
		expect(await handleTab(tabs, ["close"], "chat")).toMatchObject({
			ok: true,
		});
		expect(await handleTab(tabs, ["new", "--name", "chat"])).toMatchObject({
			ok: true,
		});
		expect(tabs.pin("chat")).not.toBe(pinned);
		expect(tabs.resolve({ tab: pinned })).toMatchObject({
			ok: false,
			code: "TAB_GONE",
		});
	});

	test("validates names before opening Chrome pages", async () => {
		const { tabs, context } = await createTabs();
		expect(await handleTab(tabs, ["rename", "codem"])).toMatchObject({
			ok: true,
		});
		expect(await handleTab(tabs, ["new", "--name", "codem"])).toMatchObject({
			code: "TAB_NAME_TAKEN",
		});
		for (const name of ["12", "t-id", "invalid/name"])
			expect(await handleTab(tabs, ["new", "--name", name])).toMatchObject({
				code: "INVALID_ARGUMENTS",
			});
		expect(context.newPage).not.toHaveBeenCalled();
		expect(await handleTab(tabs, ["close"], "missing")).toMatchObject({
			code: "TAB_NOT_FOUND",
		});
	});

	test("runs page preparation once for popups, managed pages, and scratch pages", async () => {
		const first = mockPage();
		const popup = mockPage({ opener: async () => first });
		const scratch = mockPage();
		const events = new EventEmitter();
		const context = Object.assign(events, {
			pages: () => [first],
			newPage: async () => scratch,
		}) as unknown as BrowserContext;
		for (const page of [first, popup, scratch]) page.context = () => context;
		const popupPrepared = Promise.withResolvers<void>();
		const prepare = mock(async (page: Page) => {
			if (page === popup) popupPrepared.resolve();
		});
		const onPage = mock(() => {});
		const tabs = new ManagedTabs(context, {
			onPage,
			prepare,
			changed() {},
			error() {},
		});
		await tabs.restore(first);
		events.emit("page", popup);
		await popupPrepared.promise;
		await tabs.adopt(popup);
		await tabs.newScratchPage();
		expect(tabs.list().map((tab) => tabs.page(tab))).toEqual([first, popup]);
		expect(tabs.find()).toBe(tabs.list()[0]);
		expect(prepare).toHaveBeenCalledTimes(3);
		expect(onPage).toHaveBeenCalledTimes(3);
	});

	test("timeout does not bypass cleanup on an explicit close", async () => {
		const events = new EventEmitter();
		const allowClose = Promise.withResolvers<void>();
		const cleaning = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const fail = mock(() => {});
		let closed = false;
		const close = mock(async () => {
			closed = true;
			events.emit("close");
		});
		const page = mockPage({
			once: events.once.bind(events),
			close,
			isClosed: () => closed,
		});
		const context = {
			on() {},
			pages: () => [page],
		} as unknown as BrowserContext;
		page.context = () => context;
		const afterClose = mock(async () => {
			cleaning.resolve();
			await finish.promise;
		});
		const tabs = new ManagedTabs(context, {
			changed() {},
			error: fail,
			beforeClose: () => allowClose.promise,
			afterClose,
		});
		await tabs.restore(page);
		const tab = tabs.list()[0];
		const op = new Operation();
		const work = op.start(undefined, 10, () => tabs.close(tab));
		let released = false;
		void work.settled.then(() => {
			released = true;
		});
		try {
			await expect(work.result).rejects.toThrow("timed out");
			expect(tabs.find(tab.identity.id)).toBeUndefined();
			expect(close).not.toHaveBeenCalled();
			allowClose.resolve();
			await cleaning.promise;
			expect(released).toBe(false);
			expect(close).toHaveBeenCalledTimes(1);
			expect(afterClose).toHaveBeenCalledTimes(1);
		} finally {
			allowClose.resolve();
			finish.resolve();
			await work.settled;
		}
		expect(released).toBe(true);
		expect(fail).not.toHaveBeenCalled();
	});

	test("joins concurrent closure through page cleanup", async () => {
		const events = new EventEmitter();
		const page = mockPage({
			once: events.once.bind(events),
			close: mock(async () => {
				events.emit("close");
			}),
		});
		const context = {
			on() {},
			pages: () => [page],
		} as unknown as BrowserContext;
		page.context = () => context;
		const finishing = Promise.withResolvers<void>();
		const released = Promise.withResolvers<void>();
		const beforeClose = mock(async () => {});
		const afterClose = mock(async () => {
			finishing.resolve();
			await released.promise;
		});
		const tabs = new ManagedTabs(context, {
			beforeClose,
			afterClose,
			changed() {},
			error() {},
		});
		await tabs.restore(page);
		const closing = tabs.closePage(page, { reason: "test close" });
		await finishing.promise;
		const finished = mock(() => {});
		const second = tabs.closePage(page).then(finished);
		await Promise.resolve();
		expect(finished).not.toHaveBeenCalled();
		expect(tabs.list()).toHaveLength(0);
		expect(page.close).toHaveBeenCalledWith({ reason: "test close" });
		released.resolve();
		await Promise.all([closing, second]);
		expect(page.close).toHaveBeenCalledTimes(1);
		expect(beforeClose).toHaveBeenCalledTimes(1);
		expect(afterClose).toHaveBeenCalledTimes(1);
	});

	test("releases the name and closes the page when preparation fails", async () => {
		const opened = mockPage();
		const { tabs } = await createTabs(1, {
			newPage: opened,
			prepare: async (page) => {
				if (page === opened) throw new Error("could not prepare");
			},
		});
		await expect(tabs.newTab("codem")).rejects.toThrow("could not prepare");
		expect(opened.close).toHaveBeenCalledTimes(1);
		expect(tabs.list()).toHaveLength(1);
		expect(() => tabs.pin("codem")).toThrow(
			expect.objectContaining({ code: "TAB_NOT_FOUND" }),
		);
	});
});
