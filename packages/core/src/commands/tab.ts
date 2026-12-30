import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import type { Page } from "playwright";
import { z } from "zod";
import { driverOptions } from "../browser/driver.ts";
import { keepModes } from "../browser/lifecycle.ts";
import type { ManagedTabs, TabState } from "../browser/tabs.ts";
import type { Request, Response } from "../ipc/protocol.ts";
import { jsonResponse } from "../ipc/result.ts";
import { driverCall } from "../runtime/timeout.ts";
import { tabNameSchema } from "../session/name.ts";
import {
	commandGroup,
	parsedContextCommand,
	parsedPageCommand,
	parsedQueryCommand,
	readPage,
} from "./definitions/definition.ts";

export type TabRegistry = Pick<
	ManagedTabs,
	| "activate"
	| "close"
	| "find"
	| "indexOf"
	| "list"
	| "newTab"
	| "rename"
	| "resolve"
>;

export const tabUsage = t("commands.tab.sessionNameTabListListTabs");

export const tabCommands = commandGroup(
	{ description: t("commands.tab.manageBrowserTabs"), usage: tabUsage },
	{
		list: parsedQueryCommand({
			description: t("commands.tab.listOpenTabsTheirLastKnown"),
			run: ({ listTabs }) => listTabs(),
		}),
		keep: parsedPageCommand({
			behavior: readPage,
			description: t("commands.tab.setSelectedTabSBackgroundExecution"),
			details: t("commands.tab.modesLiveEmulatesFocusAndLets"),
			args: z.object({ mode: z.enum(keepModes) }),
			run: async ({ environment, identity, input, request }) => {
				const result = await environment.setKeep(input.args.mode);
				return request.json
					? jsonResponse({ tabId: identity.id, ...result })
					: {
							ok: true,
							data: result.focusEmulated
								? t("commands.tab.emulatedFocusBackgroundCpuWorkCan", {
										id: identity.id,
										mode: result.mode,
									})
								: t("commands.tab.keepMode", {
										id: identity.id,
										mode: result.mode,
									}),
						};
			},
		}),
		new: parsedContextCommand({
			description: t("commands.tab.openNewTab"),
			args: z.object({ url: z.string().optional() }),
			options: z.object({ name: tabNameSchema.optional() }),
			run: ({ tabs, tabPage, input, signal, request }) =>
				handleNew(
					tabs,
					tabPage,
					input.args.url,
					input.options.name,
					signal,
					request.json,
				),
		}),
		rename: parsedContextCommand({
			plan: () => ({ actionTarget: "page" }),
			description: t("commands.tab.renameSelectedTab"),
			args: z.object({ name: tabNameSchema }),
			run: ({ tabs, request, input }) => {
				const selected = resolveTabTarget(tabs, request);
				tabs.rename(selected, input.args.name);
				if (request.json)
					return jsonResponse({
						tabId: selected.identity.id,
						name: selected.name,
					});
				return {
					ok: true,
					data: t("commands.tab.renamedTab", {
						id: selected.identity.id,
						name: selected.name,
					}),
				};
			},
		}),
		switch: parsedContextCommand({
			plan: () => ({ actionTarget: "page" }),
			requiresTab: true,
			description: t("commands.tab.bringTabForegroundAndSelectIt"),
			details: t("commands.tab.switchingResumesFrozenTabUnderChrome"),
			run: async ({ tabs, tabPage: pageFor, resumeTab, request, signal }) => {
				const selected = resolveTabTarget(tabs, request);
				await resumeTab(selected);
				const page = pageFor(selected);
				const title = await tabTitle(selected, page);
				const url = page.url();
				signal?.throwIfAborted();
				await page.bringToFront();
				signal?.throwIfAborted();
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
					data: t("commands.tab.switchedTab", { index, title, url }),
				};
			},
		}),
		close: parsedContextCommand({
			description: t("commands.tab.closeSelectedTab"),
			plan: () => ({ allowHeldInput: true }),
			run: async ({ tabs, tabPage: pageFor, request, signal }) => {
				const selected = resolveTabTarget(tabs, request);
				const index = tabs.indexOf(selected) + 1;
				// ManagedTabs keeps the closing page unavailable until teardown finishes.
				await driverCall(signal, () => tabs.close(selected));
				const activeTab = tabs.find();
				if (request.json)
					return jsonResponse({
						tabId: selected.identity.id,
						index,
						closed: true,
						activeTabId: activeTab?.identity.id ?? null,
					});
				const data = t("commands.tab.closedTab", { index });
				if (!activeTab || signal?.aborted) return { ok: true, data };
				return {
					ok: true,
					data: t("commands.tab.activeTabNow", {
						data,
						indexOf: tabs.indexOf(activeTab) + 1,
						value: await tabTitle(activeTab, pageFor(activeTab)),
					}),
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

export function listTabs(tabs: ManagedTabs, json: boolean): Response {
	const activeTab = tabs.find();
	const entries = tabs.list().map((tab, index) => ({
		index: index + 1,
		tabId: tab.identity.id,
		name: tab.name,
		openerTabId: tab.openerTabId,
		active: tab === activeTab,
		title: tab.dialogs.pending
			? t("commands.tab.dialogOpen")
			: (tab.title ?? null),
		url: tabs.page(tab).url(),
	}));
	if (json) return jsonResponse(entries);
	return {
		ok: true,
		data: entries
			.map(({ index, tabId, name, active, title, url, openerTabId }) => {
				const label = name
					? /* i18n-technical: Machine-readable syntax or value */ `${name} (${tabId})`
					: tabId;
				const marker = active ? " [active]" : "";
				const opener = openerTabId
					? t("commands.tab.openedBy", { openerTabId })
					: "";
				return `  ${index}. ${label}${marker}${opener} "${title ?? ""}" (${url})`;
			})
			.join("\n"),
	};
}

function tabTitle(tab: TabState, page: Page): string | Promise<string> {
	return tab.dialogs.pending ? t("commands.tab.dialogOpen") : page.title();
}

async function handleNew(
	tabs: TabRegistry,
	pageFor: (tab: TabState) => Page,
	url?: string,
	name?: string,
	signal?: AbortSignal,
	json = false,
): Promise<Response> {
	const tab = await driverCall(signal, () => tabs.newTab(name, signal));
	signal?.throwIfAborted();
	const index = tabs.activate(tab) + 1;
	const label = /* i18n-technical: Machine-readable syntax or value */ `${index} (${tab.name ?? tab.identity.id})`;
	if (url)
		await pageFor(tab).goto(url, {
			waitUntil: "domcontentloaded",
			...driverOptions(),
		});
	if (json)
		return jsonResponse({
			tabId: tab.identity.id,
			activeTabId: tab.identity.id,
			index,
			name: tab.name,
			url: pageFor(tab).url(),
		});
	if (!url)
		return { ok: true, data: t("commands.tab.openedTabBlank", { label }) };
	return { ok: true, data: t("commands.tab.openedTab", { label, url }) };
}
