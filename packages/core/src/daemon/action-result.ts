import {
	type CommandSuccess,
	type ContentSource,
	commandText,
	jsonResponse,
	markContentText,
	type ReceiptOptions,
} from "../ipc/result.ts";

import type { Observation } from "./observe.ts";

type Details = {
	observation?: Observation;
	observationSource?: ContentSource;
	tabId: string;
	actionId?: string;
	openedTabIds?: string[];
	activeTabId?: string;
};

// Only enrich a receipt we created. An eval or Flow can legitimately return
// arbitrary JSON with fields named "action" or "result".
class CompletedAction {
	readonly action: { id?: string; tabId: string; status: "completed" };
	readonly result: unknown;
	readonly openedTabIds?: string[];
	readonly activeTabId?: string;
	readonly observation?: Observation;

	constructor(value: unknown, details: Details) {
		this.action = {
			id: details.actionId,
			tabId: details.tabId,
			status: "completed",
		};
		this.result = value;
		this.observation = details.observation;
		this.openedTabIds = details.openedTabIds;
		this.activeTabId = details.activeTabId;
	}
}

export function completedAction(
	value: CommandSuccess & ReceiptOptions,
	json: boolean,
	details: Details,
): CommandSuccess & ReceiptOptions {
	const { tabId, actionId, openedTabIds, activeTabId } = details;
	const { attachments } = value;
	const content = [
		...(value.content ?? []),
		...(details.observationSource ? [details.observationSource] : []),
	];
	if (json) {
		const previous = value.data;
		const data =
			previous instanceof CompletedAction
				? { ...previous, action: { ...previous.action, id: actionId } }
				: new CompletedAction(previous, details);
		return {
			...jsonResponse(data),
			attachments,
			...(content.length && { content }),
		};
	}
	let data = value.content
		? markContentText(commandText(value), value.content)
		: commandText(value);
	if (actionId) data = `Action ${actionId} completed.\n${data}`;
	if (openedTabIds) {
		const ids = openedTabIds.join(", ") || "not yet registered";
		data += `\nFrom ${tabId}. Opened: ${ids}. Current: ${activeTabId ?? "none"}.`;
	}
	const observation = details.observation;
	if (observation) {
		data += `\nAction completed on ${tabId}. Observation on ${observation.tabId}: ${observation.status}.`;
		if (observation.status === "completed")
			data += `\n${details.observationSource ? markContentText(JSON.stringify(observation), [details.observationSource]) : JSON.stringify(observation)}`;
		else data += " Run snapshot on that tab. Do not repeat the action.";
	}
	return { ok: true, data, attachments };
}
