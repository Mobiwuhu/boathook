import { z } from "incur";
import { jsonResponse } from "../ipc/result.ts";
import { DEFAULT_TIMEOUT_MS } from "../runtime/timeout.ts";
import { tabNameSchema } from "../session/name.ts";
import {
	inspectCommand,
	parsedContextCommand,
	sessionCommandGroup,
} from "./definitions/definition.ts";

const windowIdSchema = z
	.union([
		z
			.string()
			.regex(/^[1-9]\d*$/)
			.refine((id) => Number.isSafeInteger(Number(id))),
		z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
	])
	.transform(Number);

export const windowCommands = sessionCommandGroup(
	{ description: "Manage Chrome windows created by this session" },
	{
		new: parsedContextCommand({
			description: "Open a distinct Chrome window and select its new tab",
			args: z.object({ url: z.string().min(1).optional() }),
			options: z.object({ name: tabNameSchema.optional() }),
			run: async ({
				tabs,
				tabPage,
				request,
				input,
				signal,
				executionDeadline,
			}) => {
				const { windowId, tab } = await tabs.newWindow(
					input.options.name,
					signal,
				);
				const page = tabPage(tab);
				try {
					signal.throwIfAborted();
					await page.goto(input.args.url ?? "about:blank", {
						waitUntil: "domcontentloaded",
						timeout:
							executionDeadline === undefined
								? DEFAULT_TIMEOUT_MS
								: Math.max(1, executionDeadline - performance.now()),
					});
					signal.throwIfAborted();
					tabs.activate(tab);
				} catch (error) {
					await tabs.closeWindow(windowId).catch(() => {});
					throw error;
				}
				const created = {
					windowId,
					tabId: tab.identity.id,
					name: tab.name,
					url: page.url(),
				};
				return request.json
					? jsonResponse(created)
					: {
							ok: true,
							data:
								"Opened window " +
								windowId +
								" and tab " +
								(tab.name ?? tab.identity.id) +
								": " +
								created.url,
						};
			},
		}),
		list: inspectCommand({
			description: "List session tabs by their Chrome window",
			run: async ({ listWindows, request }) => {
				const windows = await listWindows();
				if (request.json) return jsonResponse(windows);
				const lines = windows.map(({ windowId, managed, tabs }) => {
					const names = tabs.map(
						({ name, tabId, active }) =>
							(name ?? tabId) + (active ? " [current]" : ""),
					);
					return `Window ${windowId}${managed ? " [managed]" : ""}: ${names.join(", ")}`;
				});
				return {
					ok: true,
					data: lines.join("\n") || "No open windows with tracked tabs.",
				};
			},
		}),
		close: parsedContextCommand({
			description: "Close tracked tabs in one session-created window",
			args: z.object({
				id: windowIdSchema,
			}),
			run: async ({ tabs, input, request, signal }) => {
				const windowId = input.args.id;
				const result = await tabs.closeWindow(windowId, signal);
				return request.json
					? jsonResponse(result)
					: {
							ok: true,
							data:
								"Closed " +
								result.closedTabIds.length +
								" managed tab(s) in window " +
								windowId +
								(result.windowClosed
									? ". Chrome closed the window."
									: ". Chrome still has the window open."),
						};
			},
		}),
	},
);

export const inspectCommandTab = parsedContextCommand({
	description: "Open Chrome DevTools for the selected tab in a headed session",
	keepsSnapshot: true,
	run: ({ tabs, request, withPage }) =>
		withPage(async ({ activeTabState, identity }) => {
			const opened = await tabs.inspect(activeTabState);
			return request.json
				? jsonResponse({ tabId: identity.id, ...opened })
				: {
						ok: true,
						data:
							"Chrome DevTools opened for tab " +
							(activeTabState.name ?? identity.id) +
							".",
					};
		}),
});
