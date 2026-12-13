import { describe, expect, mock, test } from "bun:test";
import type { BrowserContext, Page } from "playwright";
import { ManagedTabs } from "../../packages/core/src/browser/tabs.ts";
import { handleWipe } from "../../packages/core/src/commands/wipe.ts";

function mockPage() {
	return {
		url: () => "https://example.com",
		goto: mock(async (_url: string) => {}),
		evaluate: mock(async () => {}),
		close: mock(async () => {}),
		on() {},
		once() {},
		isClosed: () => false,
	};
}

async function setup(pages = [mockPage()]) {
	const clearCookies = mock(async () => {});
	const context = {
		clearCookies,
		pages: () => pages,
		on() {},
	} as unknown as BrowserContext;
	for (const page of context.pages()) page.context = () => context;
	const tabs = new ManagedTabs(context, {
		attach() {},
		changed() {},
		error() {},
	});
	const page = pages[0];
	await tabs.restore(page as unknown as Page);
	return {
		clearCookies,
		page,
		tabs,
		wipe: () => handleWipe(context, tabs, (tab) => tabs.page(tab)),
	};
}

describe("handleWipe", () => {
	test("navigates the remaining tab and clears cookies and storage", async () => {
		const { wipe, clearCookies, page } = await setup();

		expect(await wipe()).toEqual({ ok: true, data: "Session wiped." });
		expect(page.goto).toHaveBeenCalledWith("about:blank");
		expect(clearCookies).toHaveBeenCalled();
		expect(page.evaluate).toHaveBeenCalled();
	});

	test("clears diagnostic buffers and invalidates tab references", async () => {
		const { wipe, tabs } = await setup();
		const tab = tabs.find();
		if (!tab?.identity) throw new Error("Missing fixture tab");
		tab.consoleBuffer.push({
			level: "log",
			text: "test",
			location: { url: "", lineNumber: 0, columnNumber: 0 },
			timestamp: 0,
		});
		tab.networkBuffer.push({
			status: 400,
			method: "GET",
			url: "test",
			timestamp: 0,
		});
		tab.identity.refs.entries.set("@e1", {
			ref: "@e1",
			role: "button",
			name: "Test",
			nthMatch: 0,
			totalMatches: 1,
		});
		tabs.setSnapshotId(tab, "snapshot");

		await wipe();

		expect(tab.consoleBuffer.peek()).toEqual([]);
		expect(tab.networkBuffer.peek()).toEqual([]);
		expect(tab.identity.refs.entries.size).toBe(0);
		expect(tabs.resolve({ snapshotId: "snapshot" })).toMatchObject({
			ok: false,
			code: "STALE_REF",
		});
	});

	test("closes extra tabs and activates the remaining tab", async () => {
		const first = mockPage();
		const extra = mockPage();
		const { wipe, tabs } = await setup([first, extra]);
		const active = tabs.find(1);
		if (!active) throw new Error("Missing fixture tab");
		tabs.activate(active);

		await wipe();

		expect(extra.close).toHaveBeenCalled();
		expect(first.close).not.toHaveBeenCalled();
		expect(tabs.list()).toHaveLength(1);
		expect(tabs.find()).toBe(tabs.list()[0]);
	});

	test("reports partial success if clearing storage fails", async () => {
		const { wipe, page } = await setup();
		page.evaluate.mockRejectedValueOnce(new Error("storage error"));

		expect(await wipe()).toMatchObject({
			ok: true,
			data: expect.stringContaining("Failed to clear storage: storage error"),
		});
	});

	test("reports partial success if clearing cookies fails", async () => {
		const { wipe, clearCookies } = await setup();
		clearCookies.mockRejectedValueOnce(new Error("cookie error"));

		expect(await wipe()).toMatchObject({
			ok: true,
			data: expect.stringContaining("Failed to clear cookies: cookie error"),
		});
	});

	test("reports partial success if navigating to about:blank fails", async () => {
		const { wipe, page } = await setup();
		page.goto.mockRejectedValueOnce(new Error("navigation failed"));

		expect(await wipe()).toMatchObject({
			ok: true,
			data: expect.stringContaining(
				"Failed to navigate to about:blank: navigation failed",
			),
		});
	});
});
