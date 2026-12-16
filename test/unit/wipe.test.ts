import { describe, expect, mock, spyOn, test } from "bun:test";
import type { BrowserContext, Page } from "playwright";
import { ManagedTabs } from "../../packages/core/src/browser/tabs.ts";
import { handleWipe } from "../../packages/core/src/commands/wipe.ts";

function mockPage() {
	return {
		url: () => "https://example.com",
		goto: mock(async (_url: string) => {}),
		close: mock(async () => {}),
		on() {},
		off() {},
		once() {},
		isClosed: () => false,
	};
}

async function setup(pages = [mockPage()]) {
	const clearCookies = mock(async () => {});
	const clearWebStorage = mock(async () => {});
	const context = {
		clearCookies,
		pages: () => pages,
		on() {},
	} as unknown as BrowserContext;
	for (const page of context.pages()) page.context = () => context;
	const tabs = new ManagedTabs(context, {
		changed() {},
		error() {},
	});
	const page = pages[0];
	await tabs.restore(page as unknown as Page);
	return {
		clearCookies,
		clearWebStorage,
		page,
		tabs,
		wipe: (storage?: () => Promise<void>) =>
			handleWipe({
				sessionContext: context,
				tabs,
				tabPage: (tab) => tabs.page(tab),
				clearWebStorage: storage,
				resumeTab: async () => {},
				clipboard: {},
				signal: new AbortController().signal,
			}),
	};
}

describe("handleWipe", () => {
	test("navigates the remaining tab and clears cookies and storage", async () => {
		const { wipe, clearCookies, clearWebStorage, page } = await setup();

		expect(await wipe(clearWebStorage)).toEqual({
			ok: true,
			data: "Session wiped.",
		});
		expect(page.goto).toHaveBeenCalledWith("about:blank");
		expect(clearCookies).toHaveBeenCalled();
		expect(clearWebStorage).toHaveBeenCalled();
	});

	test("clears diagnostic buffers and invalidates tab references", async () => {
		const { wipe, tabs, clearWebStorage } = await setup();
		const tab = tabs.find();
		if (!tab?.identity) throw new Error("Missing fixture tab");
		tab.consoleBuffer.push({
			level: "log",
			text: "test",
			location: { url: "", lineNumber: 0, columnNumber: 0 },
			timestamp: 0,
		});
		const clearDiagnostics = spyOn(tab.diagnostics, "clear");
		tab.identity.refs.entries.set("@e1", {
			ref: "@e1",
			role: "button",
			name: "Test",
			nthMatch: 0,
			totalMatches: 1,
		});
		tabs.setSnapshotId(tab, "snapshot");
		tab.selectedFrame = {} as never;

		await wipe(clearWebStorage);

		expect(tab.selectedFrame).toBeUndefined();
		expect(tab.consoleBuffer.peek()).toEqual([]);
		expect(clearDiagnostics).toHaveBeenCalledTimes(1);
		expect(tab.identity.refs.entries.size).toBe(0);
		expect(tabs.resolve({ snapshotId: "snapshot" })).toMatchObject({
			ok: false,
			code: "STALE_REF",
		});
	});

	test("closes extra tabs and activates the remaining tab", async () => {
		const first = mockPage();
		const extra = mockPage();
		const { wipe, tabs, clearWebStorage } = await setup([first, extra]);
		const active = tabs.find(1);
		if (!active) throw new Error("Missing fixture tab");
		tabs.activate(active);

		await wipe(clearWebStorage);

		expect(extra.close).toHaveBeenCalled();
		expect(first.close).not.toHaveBeenCalled();
		expect(tabs.list()).toHaveLength(1);
		expect(tabs.find()).toBe(tabs.list()[0]);
	});

	test("reports an incomplete wipe if Chrome cannot clear storage", async () => {
		const { wipe, clearWebStorage, clearCookies } = await setup();
		clearWebStorage.mockRejectedValueOnce(new Error("storage error"));

		expect(await wipe(clearWebStorage)).toMatchObject({
			ok: false,
			code: "WIPE_INCOMPLETE",
			error: expect.stringContaining(
				"Failed to clear web storage: storage error",
			),
		});
		expect(clearCookies).toHaveBeenCalled();
	});

	test("reports unavailable browser storage cleanup", async () => {
		const { wipe } = await setup();

		expect(await wipe()).toMatchObject({
			ok: false,
			code: "WIPE_INCOMPLETE",
			error: expect.stringContaining(
				"The managed Chrome extension is unavailable.",
			),
		});
	});

	test("continues clearing browser storage after the cookies operation fails", async () => {
		const { wipe, clearCookies, clearWebStorage } = await setup();
		clearCookies.mockRejectedValueOnce(new Error("cookie error"));

		expect(await wipe(clearWebStorage)).toMatchObject({
			ok: false,
			code: "WIPE_INCOMPLETE",
			error: expect.stringContaining("Failed to clear cookies: cookie error"),
		});
		expect(clearWebStorage).toHaveBeenCalled();
	});

	test("reports an incomplete wipe if blank navigation fails", async () => {
		const { wipe, page, clearWebStorage } = await setup();
		page.goto.mockRejectedValueOnce(new Error("navigation failed"));

		expect(await wipe(clearWebStorage)).toMatchObject({
			ok: false,
			code: "WIPE_INCOMPLETE",
			error: expect.stringContaining(
				"Failed to navigate to about:blank: navigation failed",
			),
		});
	});
});
