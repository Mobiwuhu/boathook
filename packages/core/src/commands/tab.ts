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
} & (
	| {
			target?: undefined;
			run: (
				registry: TabRegistry,
				argument: string | undefined,
				callbacks: TabCallbacks,
				json: boolean,
			) => Promise<Response>;
	  }
	| {
			target: "required" | "active";
			run: (
				registry: TabRegistry,
				tab: TabState,
				callbacks: TabCallbacks,
			) => Promise<Response>;
	  }
);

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
		usage: " [index|tabId]",
		description: "Switch to a tab by 1-based index, ID, or --tab",
		target: "required",
		run: handleSwitch,
	},
	close: {
		usage: " [index|tabId]",
		description:
			"Close a tab by 1-based index, ID, or --tab (defaults to active)",
		target: "active",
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
	request: Pick<Request, "tab" | "snapshotId" | "json"> = {},
): Promise<Response> {
	const [subcommand, argument] = args;
	const action =
		subcommand && Object.hasOwn(tabActions, subcommand)
			? tabActions[subcommand]
			: undefined;
	if (!action) return { ok: false, error: tabUsage };
	if (action.target) {
		const target = resolveTabActionTarget(
			registry,
			argument,
			request,
			action.target,
		);
		if (!target.ok) return target;
		return action.run(registry, target.tab, callbacks);
	}
	if (request.tab || request.snapshotId) {
		const target = resolveCommandTab(registry, request);
		if (!target.ok) return target;
	}
	return action.run(registry, argument, callbacks, request.json ?? false);
}

type TabTarget = { ok: true; tab: TabState } | CommandFailure;

function validateTab(
	tab: TabState | undefined,
	snapshotId?: string,
): TabTarget {
	if (!tab)
		return {
			ok: false,
			error: "找不到标签页，请用 tab list 查看。",
			code: "TAB_GONE",
			exitCode: 2,
		};
	if (snapshotId && snapshotId !== tab.identity?.snapshotId)
		return {
			ok: false,
			error: "标签页的快照已变化，请重新运行 snapshot。",
			code: "STALE_REF",
			exitCode: 2,
		};
	return { ok: true, tab };
}

function tabById(registry: TabRegistry, id: string): TabState | undefined {
	return registry.tabs.find(({ identity }) => identity?.id === id);
}

export function resolveCommandTab(
	registry: TabRegistry,
	request: Pick<Request, "tab" | "snapshotId">,
): TabTarget {
	const tab = request.tab
		? tabById(registry, request.tab)
		: registry.tabs[registry.activeTabIndex];
	return validateTab(tab, request.snapshotId);
}

function resolveTabActionTarget(
	registry: TabRegistry,
	argument: string | undefined,
	request: Pick<Request, "tab" | "snapshotId">,
	target: "required" | "active",
): TabTarget {
	if (argument === undefined) {
		if (target === "required" && !request.tab)
			return {
				ok: false,
				code: "INVALID_ARGUMENTS",
				exitCode: 2,
				error: "Select a tab by index, ID, or --tab to switch to it.",
			};
		return resolveCommandTab(registry, request);
	}
	const index = /^\d+$/.test(argument) ? Number(argument) - 1 : -1;
	const tab = argument.startsWith("t-")
		? tabById(registry, argument)
		: registry.tabs[index];
	if (!tab)
		return {
			ok: false,
			code: "INVALID_ARGUMENTS",
			exitCode: 2,
			error: `Invalid tab index or ID: ${argument}. Open tabs: 1–${registry.tabs.length}.`,
		};
	if (request.tab && tab.identity?.id !== request.tab)
		return {
			ok: false,
			code: "INVALID_ARGUMENTS",
			exitCode: 2,
			error: "The tab argument and --tab must select the same tab.",
		};
	return validateTab(tab, request.snapshotId);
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
	tab: TabState,
	callbacks: TabCallbacks,
): Promise<Response> {
	await tab.page.bringToFront();
	const index = activateTab(registry, tab) + 1;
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
	closedTab: TabState,
	callbacks: TabCallbacks,
): Promise<Response> {
	if (registry.tabs.length === 1) {
		return {
			ok: false,
			error:
				"Cannot close the only open tab. Use 'boathook stop NAME' to stop the daemon.",
		};
	}

	const closedDisplayIndex = registry.tabs.indexOf(closedTab) + 1;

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
