import { t } from "@boathook/i18n";
import type { PageActivity } from "../browser/activity.ts";
import {
	type CommandReport,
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
	receiver?: { actionId: string; json: boolean };
	private tabId?: string;
	private startedAt?: number;
	private result?: CommandSuccess;
	private observedTab?: string;
	private activity?: PageActivity;
	private network?: Observation["network"];

	constructor(readonly observeRequested = false) {}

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
		if (response.ok || response.report || this.receiver?.json === false)
			return response;
		const tabId = this.tabId;
		const actionId = this.receiver?.actionId;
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
		const report: CommandReport =
			result && tabId
				? completedAction(result, true, { actionId, tabId, observation })
				: {
						kind: "action",
						...jsonResponse({
							action: {
								id: actionId,
								tabId,
								status:
									this.startedAt === undefined ? "not-started" : "unknown",
							},
							observation:
								observation ??
								(this.observeRequested
									? { status: "skipped", tabId }
									: undefined),
						}),
					};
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

export function completedAction(
	value: CommandSuccess,
	json: boolean,
	details: Details,
): CommandReport {
	const { tabId, actionId, openedTabIds, activeTabId } = details;
	const { attachments } = value;
	if (json) {
		const data = {
			action: { id: actionId, tabId, status: "completed" },
			result: value.data,
			openedTabIds,
			activeTabId,
			observation: details.observation,
		};
		return { ...jsonResponse(data), kind: "action", attachments };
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
		const { error, ...summary } = observation;
		data += t("daemon.actionResult.actionCompletedObservation", {
			tabId,
			tabId2: observation.tabId,
			status: observation.status,
		});
		if (observation.status !== "completed")
			data += ` ${error?.message ?? t("daemon.actionResult.checkTabBeforeSnapshot")}`;
		if (typeof observation.snapshot === "string") {
			const { snapshot, ...details } = summary;
			data += `\n${snapshot}\n${JSON.stringify(details)}`;
		} else if (observation.status === "completed" || observation.network)
			data += `\n${JSON.stringify(summary)}`;
	}
	return { ok: true, data, attachments };
}
