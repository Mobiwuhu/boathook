import {
	type CommandSuccess,
	commandText,
	jsonResponse,
} from "../ipc/result.ts";

type Details = {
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

	constructor(value: unknown, details: Details) {
		this.action = {
			id: details.actionId,
			tabId: details.tabId,
			status: "completed",
		};
		this.result = value;
		this.openedTabIds = details.openedTabIds;
		this.activeTabId = details.activeTabId;
	}
}

export function completedAction(
	value: CommandSuccess,
	json: boolean,
	details: Details,
): CommandSuccess {
	const { tabId, actionId, openedTabIds, activeTabId } = details;
	const { attachments } = value;
	if (json) {
		const previous = value.data;
		const data =
			previous instanceof CompletedAction
				? { ...previous, action: { ...previous.action, id: actionId } }
				: new CompletedAction(previous, details);
		return { ...jsonResponse(data), attachments };
	}
	let data = commandText(value);
	if (actionId) data = `Action ${actionId} completed.\n${data}`;
	if (openedTabIds) {
		const ids = openedTabIds.join(", ") || "not yet registered";
		data += `\nFrom ${tabId}. Opened: ${ids}. Current: ${activeTabId ?? "none"}.`;
	}
	return { ok: true, data, attachments };
}
