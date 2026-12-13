import { CommandError } from "@boathook/plugin-sdk";
import { Errors, Parser, z } from "incur";
import type { Page } from "playwright";
import type { ManagedTabs, TabState } from "../browser/tabs.ts";
import type { Request, Response } from "../ipc/protocol.ts";
import { jsonResponse } from "../ipc/result.ts";
import { DEFAULT_TIMEOUT_MS } from "../runtime/timeout.ts";
import { isTabId } from "../session/name.ts";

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

export const tabSubcommands = [
	"list",
	"new",
	"rename",
	"switch",
	"close",
] as const;
export const tabArgs = z.object({
	action: z.enum(tabSubcommands),
	value: z.string().optional(),
});
export const tabOptions = z.object({ name: z.string().optional() });

export const tabUsage = `boathook --session NAME tab list                       List tabs and mark the current one
boathook --session NAME tab new [url] [--name NAME]     Open a tab and set it as current
boathook --session NAME [--tab TAB] tab rename NAME     Name the selected or current tab
boathook --session NAME [--tab TAB] tab switch [index|tabId]  Set the current tab
boathook --session NAME [--tab TAB] tab close [index|tabId]   Close the selected or current tab

TAB is a tab name or ID. Tab positions start at 1.`;

const tabOperands = tabArgs.safeExtend({
	extraPositionals: z
		.array(z.never({ error: "Unexpected positional arguments." }))
		.optional(),
});

function invalidArguments(message: string): CommandError {
	return new CommandError("INVALID_ARGUMENTS", message, 2);
}

export async function handleTab(
	tabs: TabRegistry,
	pageFor: (tab: TabState) => Page,
	request: Request,
	signal?: AbortSignal,
	deadline?: number,
): Promise<Response> {
	let input: Parser.parse.ReturnType<typeof tabOperands, typeof tabOptions>;
	try {
		input = Parser.parse(request.args, {
			args: tabOperands,
			options: tabOptions,
		});
	} catch (error) {
		const message =
			error instanceof Errors.BaseError ? error.shortMessage : String(error);
		throw invalidArguments(`${message}\n${tabUsage}`);
	}
	const { action, value } = input.args;
	const { name } = input.options;
	if (name !== undefined && action !== "new")
		throw invalidArguments(
			"Use --name with tab new. Use tab rename NAME to change a name.",
		);

	signal?.throwIfAborted();
	if (action === "list") {
		if (value !== undefined)
			throw invalidArguments("Use tab list without a positional argument.");
		return handleList(tabs, pageFor, request.json ?? false);
	}
	if (action === "new")
		return handleNew(tabs, pageFor, value, name, signal, deadline);
	if (action === "rename") {
		if (value === undefined)
			throw invalidArguments("Use tab rename NAME to name a tab.");
		const selected = resolveTabTarget(tabs, request, undefined);
		tabs.rename(selected, value);
		return {
			ok: true,
			data: `Renamed tab ${selected.identity.id} to ${selected.name}.`,
		};
	}
	if (action === "switch" && value === undefined && request.tab === undefined)
		throw invalidArguments(
			"Select a tab by index, ID, or --tab to switch to it.",
		);

	const selected = resolveTabTarget(tabs, request, value);
	if (action === "switch") {
		const index = tabs.activate(selected) + 1;
		const page = pageFor(selected);
		return {
			ok: true,
			data: `Switched to tab ${index}: "${await tabTitle(selected, page)}" (${page.url()})`,
		};
	}

	const index = tabs.indexOf(selected) + 1;
	await tabs.close(selected);
	const activeTab = tabs.find();
	const data = `Closed tab ${index}.`;
	if (!activeTab || signal?.aborted) return { ok: true, data };
	return {
		ok: true,
		data: `${data} Active tab is now ${tabs.indexOf(activeTab) + 1}: "${await tabTitle(activeTab, pageFor(activeTab))}"`,
	};
}

function resolveTabTarget(
	tabs: TabRegistry,
	request: Pick<Request, "tab" | "snapshotId">,
	argument: string | undefined,
): TabState {
	let id = argument;
	if (argument !== undefined && !isTabId(argument)) {
		const index = /^\d+$/.test(argument) ? Number(argument) - 1 : -1;
		id = tabs.find(index)?.identity.id;
		if (id === undefined)
			throw invalidArguments(
				`Invalid tab index or ID: ${argument}. Open tabs: 1–${tabs.list().length}.`,
			);
	}
	if (id !== undefined && request.tab !== undefined && id !== request.tab)
		throw invalidArguments(
			"The tab argument and --tab must select the same tab.",
		);
	const resolved = tabs.resolve({
		tab: id ?? request.tab,
		snapshotId: request.snapshotId,
	});
	if (!resolved.ok)
		throw new CommandError(
			resolved.code ?? "TAB_GONE",
			resolved.error,
			resolved.exitCode,
		);
	return resolved.tab;
}

async function handleList(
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
			.map(({ index, tabId, name, active, title, url }) => {
				const label = name ? `${name} (${tabId})` : tabId;
				const marker = active ? " [active]" : "";
				return `  ${index}. ${label}${marker} "${title}" (${url})`;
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
