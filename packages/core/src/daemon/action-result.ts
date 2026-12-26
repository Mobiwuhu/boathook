import { t } from "@boathook/i18n";
import {
	type CommandSuccess,
	commandText,
	jsonResponse,
} from "../ipc/result.ts";

import type { Observation } from "./observe.ts";

type Details = {
	observation?: Observation;
	tabId: string;
	actionId?: string;
	openedTabIds?: string[];
	activeTabId?: string;
};

// Only enrich a receipt we created. An eval or script can legitimately return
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
	if (actionId)
		data = t("daemon.actionResult.actionCompleted", { actionId, data });
	if (openedTabIds) {
		const ids =
			openedTabIds.join(", ") || t("daemon.actionResult.unregistered");
		data += t("daemon.actionResult.openedTabs", {
			tabId,
			ids,
			activeTabId: activeTabId ?? t("daemon.actionResult.noActiveTab"),
		});
	}
	const observation = details.observation;
	if (observation) {
		data += t("daemon.actionResult.actionCompletedObservation", {
			tabId,
			tabId2: observation.tabId,
			status: observation.status,
		});
		if (observation.status === "completed" || observation.network)
			data += `\n${JSON.stringify(observation)}`;
		if (observation.status !== "completed")
			data += t("daemon.actionResult.runSnapshotThatTabDoNot");
	}
	return { ok: true, data, attachments };
}
