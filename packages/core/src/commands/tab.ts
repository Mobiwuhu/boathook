import type { ManagedTabs, TabSpace, TabState } from "../browser/tabs.ts";
import type { CommandFailure, Request, Response } from "../ipc/protocol.ts";
import { jsonResponse } from "../ipc/result.ts";

type TabAction = {
	usage: string;
	description: string;
} & (
	| {
			target?: undefined;
			run: (
				tabs: ManagedTabs,
				space: TabSpace,
				argument: string | undefined,
				json: boolean,
			) => Promise<Response>;
	  }
	| {
			target: "required" | "active";
			run: (
				tabs: ManagedTabs,
				space: TabSpace,
				tab: TabState,
			) => Promise<Response>;
	  }
);

const tabActions: Readonly<Record<string, TabAction>> = {
	list: {
		usage: "",
		description: "List open tabs in the selected Space",
		run: (tabs, space, _target, json) => handleList(tabs, space, json),
	},
	new: {
		usage: " [url]",
		description: "Open a new tab in the selected Space",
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

export function tabTarget([action, argument]: string[], tab?: string) {
	if (tab !== undefined) return tab;
	if ((action === "switch" || action === "close") && argument?.startsWith("t-"))
		return argument;
}

export async function handleTab(
	tabs: ManagedTabs,
	args: string[],
	request: Pick<Request, "tab" | "snapshotId" | "json"> = {},
	space = tabs.selectSpace(undefined, tabTarget(args, request.tab)),
): Promise<Response> {
	const [subcommand, argument] = args;
	const action =
		subcommand && Object.hasOwn(tabActions, subcommand)
			? tabActions[subcommand]
			: undefined;
	if (!action) return { ok: false, error: tabUsage };
	if (action.target) {
		const target = resolveTabActionTarget(
			tabs,
			space,
			argument,
			request,
			action.target,
		);
		if (!target.ok) return target;
		return action.run(tabs, space, target.tab);
	}
	if (request.tab || request.snapshotId) {
		const target = tabs.resolve(request, space);
		if (!target.ok) return target;
	}
	return action.run(tabs, space, argument, request.json ?? false);
}

type TabTarget = { ok: true; tab: TabState } | CommandFailure;

function resolveTabActionTarget(
	tabs: ManagedTabs,
	space: TabSpace,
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
		return tabs.resolve(request, space);
	}
	const index = /^\d+$/.test(argument) ? Number(argument) - 1 : -1;
	const tab = tabs.find(argument.startsWith("t-") ? argument : index, space);
	if (!tab)
		return {
			ok: false,
			code: "INVALID_ARGUMENTS",
			exitCode: 2,
			error: `Invalid tab index or ID: ${argument}. Open tabs: 1–${tabs.list(space).length}.`,
		};
	if (request.tab && tab.identity?.id !== request.tab)
		return {
			ok: false,
			code: "INVALID_ARGUMENTS",
			exitCode: 2,
			error: "The tab argument and --tab must select the same tab.",
		};
	return tabs.resolve(request, space, tab);
}

async function handleList(
	tabs: ManagedTabs,
	space: TabSpace,
	json: boolean,
): Promise<Response> {
	const activeTab = tabs.find(undefined, space);
	const entries = await Promise.all(
		tabs.list(space).map(async (tab, index) => ({
			index: index + 1,
			tabId: tab.identity?.id,
			active: tab === activeTab,
			title: await tab.page.title(),
			url: tab.page.url(),
		})),
	);
	if (json) return jsonResponse(entries);
	const data = entries
		.map(({ index, tabId, active, title, url }) => {
			const marker = active ? " [active]" : "";
			return `  ${index}.${tabId ? ` ${tabId}` : ""}${marker} "${title}" (${url})`;
		})
		.join("\n");
	return { ok: true, data };
}

async function handleNew(
	tabs: ManagedTabs,
	space: TabSpace,
	url: string | undefined,
): Promise<Response> {
	try {
		const tabState = await tabs.newTab(space);
		const index = tabs.activate(tabState) + 1;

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
	tabs: ManagedTabs,
	_space: TabSpace,
	tab: TabState,
): Promise<Response> {
	const index = (await tabs.focus(tab)) + 1;

	const title = await tab.page.title();
	const url = tab.page.url();

	return {
		ok: true,
		data: `Switched to tab ${index}: "${title}" (${url})`,
	};
}

async function handleClose(
	tabs: ManagedTabs,
	space: TabSpace,
	closedTab: TabState,
): Promise<Response> {
	if (tabs.tabCountFor(closedTab) === 1) {
		return {
			ok: false,
			error:
				"Cannot close the only open tab in a Space. Use 'boathook space close NAME' to close a custom Space or 'boathook stop NAME' to stop the daemon.",
		};
	}

	const closedDisplayIndex = tabs.indexOf(closedTab) + 1;

	await tabs.close(closedTab);

	const activeTab = tabs.find(undefined, space);
	if (!activeTab)
		return { ok: true, data: `Closed tab ${closedDisplayIndex}.` };
	const title = await activeTab.page.title();

	return {
		ok: true,
		data: `Closed tab ${closedDisplayIndex}. Active tab is now ${tabs.indexOf(activeTab) + 1}: "${title}"`,
	};
}
