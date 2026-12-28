import { t } from "@boathook/i18n";
import type { PageActivity } from "../browser/activity.ts";
import {
	type CommandSuccess,
	commandText,
	jsonResponse,
	type Response,
} from "../ipc/result.ts";
import type { Observation } from "./observe.ts";

// One plan belongs to one request. The supervisor may send a timeout while
// the handler is still waiting for Chrome, so read the evidence at reply time.
export class ActionProgress {
	private tabId?: string;
	private started = false;
	private result?: CommandSuccess;
	private observedTab?: string;
	private activity?: PageActivity;
	private network?: Observation["network"];

	bind(tabId: string, activity?: PageActivity) {
		this.tabId = tabId;
		this.activity = activity;
		if (activity) this.observedTab = tabId;
	}

	start() {
		// Input setup and the handler can both cause side effects. A driver error
		// cannot establish whether the page or server applied a write.
		this.started = true;
	}

	observing(result: CommandSuccess, tabId: string, activity?: PageActivity) {
		this.result = result;
		this.observedTab = tabId;
		this.activity = activity;
	}

	finish() {
		// A driver error reaches the socket after disposal, a hard deadline can
		// reach it earlier. Keep pending request descriptions across disposal.
		if (!this.result) this.network = this.activity?.summary(0);
		this.activity = undefined;
	}

	receipt(response: Response): Response {
		if (response.ok || response.report) return response;
		const tabId = this.tabId;
		const result = this.result;
		const observation: Observation | undefined = this.observedTab
			? {
					tabId: this.observedTab,
					status: result ? "timeout" : "skipped",
					network: this.network ?? this.activity?.summary(0),
				}
			: undefined;
		const report =
			result && tabId
				? completedAction(result, true, { tabId, observation })
				: jsonResponse({
						action: { tabId, status: this.started ? "unknown" : "not-started" },
						observation,
					});
		return { ...response, report };
	}
}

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
		if (observation.status !== "completed")
			data += t("daemon.actionResult.runSnapshotThatTabDoNot");
		if (typeof observation.snapshot === "string") {
			const { snapshot, ...details } = observation;
			data += "\n" + snapshot + "\n" + JSON.stringify(details);
		} else if (observation.status === "completed" || observation.network)
			data += `\n${JSON.stringify(observation)}`;
	}
	return { ok: true, data, attachments };
}
