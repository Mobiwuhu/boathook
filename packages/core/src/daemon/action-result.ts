import { t } from "@boathook/i18n";
import type { PageActivity } from "../browser/activity.ts";
import {
	type CommandSuccess,
	commandText,
	jsonResponse,
	type Response,
} from "../ipc/result.ts";
import type { ActionTiming } from "../runtime/action.ts";
import type { Observation } from "./observe.ts";

// One plan belongs to one request. The supervisor may send a timeout while
// the handler is still waiting for Chrome, so read the evidence at reply time.
export class ActionProgress {
	private tabId?: string;
	private startedAt?: number;
	private result?: CommandSuccess;
	private observedTab?: string;
	private activity?: PageActivity;
	private network?: Observation["network"];

	bind(tabId: string, activity?: PageActivity) {
		this.tabId = tabId;
		this.activity = activity;
	}

	start() {
		// Input setup and the handler can both cause side effects. A driver error
		// cannot establish whether the page or server applied a write.
		this.startedAt ??= performance.now();
	}

	confirm(result: Response, signal: AbortSignal): ActionTiming | undefined {
		if (
			this.startedAt === undefined ||
			this.result ||
			!result.ok ||
			signal.aborted
		)
			return;
		this.result = result;
		return { startedAt: this.startedAt, completedAt: performance.now() };
	}

	observing(tabId: string, activity?: PageActivity) {
		this.observedTab = tabId;
		this.activity = activity;
	}

	finish() {
		// A driver error reaches the socket after disposal, a hard deadline can
		// reach it earlier. Keep pending request descriptions across disposal.
		if (!this.observedTab) this.network = this.activity?.summary(0);
		this.activity = undefined;
	}

	receipt(response: Response): Response {
		if (response.ok || response.report) return response;
		const tabId = this.tabId;
		const result = this.result;
		const network = this.network ?? this.activity?.summary(0);
		const target = this.observedTab ?? (network && tabId);
		const observation: Observation | undefined = target
			? {
					tabId: target,
					status: this.observedTab ? "timeout" : "skipped",
					network,
				}
			: undefined;
		const report =
			result && tabId
				? completedAction(result, true, { tabId, observation })
				: jsonResponse({
						action: {
							tabId,
							status: this.startedAt === undefined ? "not-started" : "unknown",
						},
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
			data += `\n${snapshot}\n${JSON.stringify(details)}`;
		} else if (observation.status === "completed" || observation.network)
			data += `\n${JSON.stringify(observation)}`;
	}
	return { ok: true, data, attachments };
}
