import { CommandError } from "@boathook/plugin-sdk";
import { z } from "incur";
import type { Page } from "playwright";
import { keepModes } from "../browser/lifecycle.ts";
import type { ManagedTabs, TabState } from "../browser/tabs.ts";
import type { Request, Response } from "../ipc/protocol.ts";
import { jsonResponse } from "../ipc/result.ts";
import { DEFAULT_TIMEOUT_MS } from "../runtime/timeout.ts";
import { tabNameSchema } from "../session/name.ts";
import {
	inspectCommand,
	parsedContextCommand,
	parsedPageCommand,
	sessionCommandGroup,
} from "./definitions/definition.ts";

export type TabRegistry = Pick<
	ManagedTabs,
	| "activate"
	| "clearMemory"
	| "close"
	| "find"
	| "indexOf"
	| "list"
	| "newTab"
	| "rename"
	| "resolve"
>;

export const tabUsage = `boathook --session NAME tab list                       List tabs and mark the current one
boathook --session NAME tab new [url] [--name NAME]     Open a tab and set it as current
boathook --session NAME [--tab TAB] tab rename NAME     Name the selected or current tab
boathook --session NAME --tab TAB tab switch  Resume and focus the tab in Chrome and select it for later commands
boathook --session NAME [--tab TAB] tab close   Close the selected or current tab
boathook --session NAME [--tab TAB] tab keep <live|throttled|frozen>

TAB is a tab name or ID. Tab positions start at 1. --tab selects one command.
To keep using the same tab across calls, reuse its ID from tab list.`;

export const tabCommands = sessionCommandGroup(
	{ description: "Manage browser tabs", usage: tabUsage },
	{
		list: inspectCommand({
			description: "List open tabs",
			run: ({ listTabs }) => listTabs(),
		}),
		keep: parsedPageCommand({
			description: "Set the selected tab's background execution policy",
			details:
				"Modes: live emulates focus and lets work continue. throttled restores Chrome background scheduling. frozen suspends page tasks. The actual Chrome foreground tab stays selected.",
			args: z.object({ mode: z.enum(keepModes) }),
			keepsSnapshot: true,
			run: async ({ environment, identity, input, request }) => {
				const result = await environment.setKeep(input.args.mode);
				return request.json
					? jsonResponse({ tabId: identity.id, ...result })
					: {
							ok: true,
							data:
								"Tab " +
								identity.id +
								": " +
								result.mode +
								(result.focusEmulated
									? " (emulated focus, background CPU work can continue)."
									: "."),
						};
			},
		}),
		new: parsedContextCommand({
			description: "Open a new tab",
			args: z.object({ url: z.string().optional() }),
			options: z.object({ name: tabNameSchema.optional() }),
			run: ({ tabs, tabPage, input, signal, executionDeadline }) =>
				handleNew(
					tabs,
					tabPage,
					input.args.url,
					input.options.name,
					signal,
					executionDeadline,
				),
		}),
		rename: parsedContextCommand({
			description: "Rename the selected tab",
			args: z.object({ name: tabNameSchema }),
			run: ({ tabs, request, input }) => {
				const selected = resolveTabTarget(tabs, request);
				tabs.rename(selected, input.args.name);
				return {
					ok: true,
					data: `Renamed tab ${selected.identity.id} to ${selected.name}.`,
				};
			},
		}),
		switch: parsedContextCommand({
			description:
				"Bring the tab to the foreground and select it for subsequent commands",
			details:
				"Switching resumes a frozen tab under Chrome's native scheduling. Ordinary --tab actions keep the current selection and foreground tab.",
			run: async ({ tabs, tabPage: pageFor, resumeTab, request, signal }) => {
				if (!request.tab)
					throw new CommandError(
						"INVALID_ARGUMENTS",
						"Select a tab with --tab NAME or --tab ID to switch to it.",
						2,
					);
				const selected = resolveTabTarget(tabs, request);
				await resumeTab(selected);
				const page = pageFor(selected);
				const title = await tabTitle(selected, page);
				const url = page.url();
				signal?.throwIfAborted();
				await page.bringToFront();
				const index = tabs.activate(selected) + 1;
				const tabId = selected.identity.id;
				if (request.json)
					return jsonResponse({
						tabId,
						activeTabId: tabId,
						name: selected.name,
						index,
						title,
						url,
					});
				return {
					ok: true,
					data: `Switched to tab ${index}: "${title}" (${url})`,
				};
			},
		}),
		close: parsedContextCommand({
			description: "Close the selected tab",
			run: async ({ tabs, tabPage: pageFor, request, signal }) => {
				const selected = resolveTabTarget(tabs, request);
				const index = tabs.indexOf(selected) + 1;
				await tabs.close(selected);
				const activeTab = tabs.find();
				const data = `Closed tab ${index}.`;
				if (!activeTab || signal?.aborted) return { ok: true, data };
				return {
					ok: true,
					data: `${data} Active tab is now ${tabs.indexOf(activeTab) + 1}: "${await tabTitle(activeTab, pageFor(activeTab))}"`,
				};
			},
		}),
	},
);

function resolveTabTarget(
	tabs: TabRegistry,
	request: Pick<Request, "tab" | "snapshotId">,
): TabState {
	const resolved = tabs.resolve(request);
	if (!resolved.ok)
		throw new CommandError(
			resolved.code ?? "TAB_GONE",
			resolved.error,
			resolved.exitCode,
		);
	return resolved.tab;
}

export async function listTabs(
	tabs: TabRegistry,
	pageFor: (tab: TabState) => Page,
	json: boolean,
): Promise<Response> {
	const activeTab = tabs.find();
	const outcomes = await Promise.allSettled(
		tabs.list().map(async (tab, index) => {
			const page = pageFor(tab);
			return {
				index: index + 1,
				tabId: tab.identity.id,
				name: tab.name,
				openerTabId: tab.openerTabId,
				active: tab === activeTab,
				title: await tabTitle(tab, page),
				url: page.url(),
			};
		}),
	);
	const entries = outcomes.map((outcome) => {
		if (outcome.status === "rejected") throw outcome.reason;
		return outcome.value;
	});
	if (json) return jsonResponse(entries);
	return {
		ok: true,
		data: entries
			.map(({ index, tabId, name, active, title, url, openerTabId }) => {
				const label = name ? `${name} (${tabId})` : tabId;
				const marker = active ? " [active]" : "";
				const opener = openerTabId ? ` [opened by ${openerTabId}]` : "";
				return `  ${index}. ${label}${marker}${opener} "${title}" (${url})`;
			})
			.join("\n"),
	};
}

function tabTitle(tab: TabState, page: Page): string | Promise<string> {
	return tab.dialogs.pending ? "(dialog open)" : page.title();
}

async function handleNew(
	tabs: TabRegistry,
	pageFor: (tab: TabState) => Page,
	url?: string,
	name?: string,
	signal?: AbortSignal,
	deadline?: number,
): Promise<Response> {
	const tab = await tabs.newTab(name);
	signal?.throwIfAborted();
	const index = tabs.activate(tab) + 1;
	const label = `${index} (${tab.name ?? tab.identity.id})`;
	if (!url) return { ok: true, data: `Opened tab ${label} (blank)` };
	await pageFor(tab).goto(url, {
		waitUntil: "domcontentloaded",
		timeout:
			deadline === undefined
				? DEFAULT_TIMEOUT_MS
				: Math.max(1, deadline - performance.now()),
	});
	return { ok: true, data: `Opened tab ${label}: ${url}` };
}
