import {
	activateTab,
	removeTab,
	type TabRegistry,
	type TabState,
} from "../browser/tabs.ts";
import type { CommandFailure, Request, Response } from "../ipc/protocol.ts";
import { jsonResponse } from "../ipc/result.ts";

export type { TabRegistry, TabState } from "../browser/tabs.ts";

export type TabCallbacks = {
	changed: () => void;
	createTab: () => Promise<TabState>;
};

type TabAction = {
	usage: string;
	description: string;
	run: (
		registry: TabRegistry,
		target: string | undefined,
		callbacks: TabCallbacks,
		json: boolean,
	) => Promise<Response>;
};

const tabActions: Readonly<Record<string, TabAction>> = {
	list: {
		usage: "",
		description: "List open tabs",
		run: (registry, _target, _callbacks, json) => handleList(registry, json),
	},
	new: {
		usage: " [url]",
		description: "Open a new tab",
		run: handleNew,
	},
	switch: {
		usage: " <index|tabId>",
		description: "Switch to a tab by 1-based index or ID",
		run: handleSwitch,
	},
	close: {
		usage: " [index|tabId]",
		description: "Close a tab (defaults to the active tab)",
		run: handleClose,
	},
};

export const tabSubcommands = Object.keys(tabActions);
export const tabUsage = Object.entries(tabActions)
	.map(
		([name, { usage, description }]) =>
			`boathook --session NAME tab ${name}${usage}    ${description}`,
	)
	.join("\n");

export async function handleTab(
	registry: TabRegistry,
	args: string[],
	callbacks: TabCallbacks,
	json = false,
): Promise<Response> {
	const [subcommand, target] = args;
	const action =
		subcommand && Object.hasOwn(tabActions, subcommand)
			? tabActions[subcommand]
			: undefined;
	if (!action) return { ok: false, error: tabUsage };
	return action.run(registry, target, callbacks, json);
}

export function resolveCommandTab(
	registry: TabRegistry,
	request: Pick<Request, "tab" | "snapshotId">,
): { ok: true; tab: TabState } | CommandFailure {
	const tab = request.tab
		? registry.tabs.find(({ identity }) => identity?.id === request.tab)
		: registry.tabs[registry.activeTabIndex];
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

async function handleList(
	registry: TabRegistry,
	json: boolean,
): Promise<Response> {
	const tabs = await Promise.all(
		registry.tabs.map(async (tab, index) => ({
			index: index + 1,
			tabId: tab.identity?.id,
			active: index === registry.activeTabIndex,
			title: await tab.page.title(),
			url: tab.page.url(),
		})),
	);
	if (json) return jsonResponse(tabs);
	const data = tabs
		.map(({ index, tabId, active, title, url }) => {
			const marker = active ? " [active]" : "";
			return `  ${index}.${tabId ? ` ${tabId}` : ""}${marker} "${title}" (${url})`;
		})
		.join("\n");
	return { ok: true, data };
}

function tabIndex(registry: TabRegistry, target: string): number {
	return target.startsWith("t-")
		? registry.tabs.findIndex(({ identity }) => identity?.id === target) + 1
		: Number.parseInt(target, 10);
}

async function handleNew(
	registry: TabRegistry,
	url: string | undefined,
	callbacks: TabCallbacks,
): Promise<Response> {
	try {
		const tabState = await callbacks.createTab();
		if (!registry.tabs.includes(tabState)) registry.tabs.push(tabState);
		const index = activateTab(registry, tabState) + 1;
		callbacks.changed();

		const label = tabState.identity
			? `${index} (${tabState.identity.id})`
			: String(index);

		if (url) {
			await tabState.page.goto(url, {
				waitUntil: "domcontentloaded",
				timeout: 30_000,
			});
			return {
				ok: true,
				data: `Opened tab ${label}: ${url}`,
			};
		}

		return {
			ok: true,
			data: `Opened tab ${label} (blank)`,
		};
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return { ok: false, error: message };
	}
}

async function handleSwitch(
	registry: TabRegistry,
	indexArg: string | undefined,
	callbacks: TabCallbacks,
): Promise<Response> {
	if (!indexArg) {
		return {
			ok: false,
			error:
				"Missing tab index. Usage: boathook --session NAME tab switch <index>",
		};
	}

	const index = tabIndex(registry, indexArg);
	if (Number.isNaN(index)) {
		return {
			ok: false,
			error: `Invalid tab index: ${indexArg}. Must be a number.`,
		};
	}

	const tab = registry.tabs[index - 1];
	if (!tab) {
		return {
			ok: false,
			error: `Invalid tab index: ${index}. Open tabs: 1–${registry.tabs.length}.`,
		};
	}

	await tab.page.bringToFront();
	activateTab(registry, tab);
	callbacks.changed();

	const title = await tab.page.title();
	const url = tab.page.url();

	return {
		ok: true,
		data: `Switched to tab ${index}: "${title}" (${url})`,
	};
}

async function handleClose(
	registry: TabRegistry,
	indexArg: string | undefined,
	callbacks: TabCallbacks,
): Promise<Response> {
	if (registry.tabs.length === 1) {
		return {
			ok: false,
			error:
				"Cannot close the only open tab. Use 'boathook stop NAME' to stop the daemon.",
		};
	}

	let closeIndex: number;

	if (indexArg) {
		const parsed = tabIndex(registry, indexArg);
		if (Number.isNaN(parsed) || parsed < 1 || parsed > registry.tabs.length) {
			return {
				ok: false,
				error: `Invalid tab index: ${indexArg}. Open tabs: 1–${registry.tabs.length}.`,
			};
		}
		closeIndex = parsed - 1;
	} else {
		closeIndex = registry.activeTabIndex;
	}

	const closedTab = registry.tabs[closeIndex];
	if (!closedTab) return { ok: false, error: "No open tab to close." };
	const closedDisplayIndex = closeIndex + 1;

	await closedTab.page.close();
	removeTab(registry, closedTab);

	callbacks.changed();

	const activeTab = registry.tabs[registry.activeTabIndex];
	if (!activeTab)
		return { ok: true, data: `Closed tab ${closedDisplayIndex}.` };
	const title = await activeTab.page.title();

	return {
		ok: true,
		data: `Closed tab ${closedDisplayIndex}. Active tab is now ${registry.activeTabIndex + 1}: "${title}"`,
	};
}
