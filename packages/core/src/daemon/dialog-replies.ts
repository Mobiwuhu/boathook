import { randomUUID } from "node:crypto";
import { t } from "@boathook/i18n";
import type { PendingDialog } from "../browser/dialogs.ts";
import {
	type CommandReport,
	jsonResponse,
	type Response,
} from "../ipc/result.ts";
import type { ActionProgress } from "./action-result.ts";

export type DialogNotice = (
	tabId: string,
	dialog: PendingDialog,
	owner: ActionProgress,
) => void;

type Action = { actionId: string; tabId: string };
type Wait = Action & { dialog: PendingDialog; owner: ActionProgress };
type Update = Wait | { result: Response };

function waiting(
	{ actionId, tabId, dialog }: Wait,
	json: boolean,
): CommandReport {
	const { id: dialogId, type, message } = dialog;
	return json
		? jsonResponse({
				waitingForDialog: true,
				actionId,
				tabId,
				dialogId,
				type,
				message,
			})
		: {
				ok: true,
				data: t("daemon.dialogReplies.waitingDialogActionUseTabDialog", {
					type,
					message,
					actionId,
					tabId,
					dialogId,
					tabId2: tabId,
					dialogId2: dialogId,
				}),
			};
}

function receipt(update: Update, json: boolean): Response {
	if ("dialog" in update) {
		const response = waiting(update, json);
		return response.format === "json"
			? { ...response, kind: "waitingForDialog" }
			: response;
	}
	return update.result;
}

// An early reply changes the recipient, never the lifetime of the scheduled
// operation. A dialog owns exactly one promise for the next update.
export class DialogReplies {
	private readonly replies = new WeakMap<
		PendingDialog,
		{ wait: Wait; next: Promise<Update> }
	>();
	private readonly waiting = new Map<string, Wait>();
	private readonly completed = new Map<
		string,
		Action & { status: string; code?: string }
	>();

	async serve(
		json: boolean,
		send: (response: Response) => Promise<void>,
		run: (notice: DialogNotice) => Promise<Response>,
	) {
		let wait: Wait | undefined;
		let next: PromiseWithResolvers<Update> | undefined;
		let sent: Promise<void> | undefined;
		let done = false;
		const original = await run((tabId, dialog, owner) => {
			if (done || !dialog.waiting) return;
			const actionId = wait?.actionId ?? `a-${randomUUID()}`;
			if (wait) this.replies.delete(wait.dialog);
			wait = { actionId, tabId, dialog, owner };
			this.waiting.set(actionId, wait);
			if (next) next.resolve(wait);
			else sent = send(receipt(wait, json));
			next = Promise.withResolvers<Update>();
			this.replies.set(dialog, { wait, next: next.promise });
		});
		done = true;
		if (!wait || !next) return send(original);
		const result: Response = wait.dialog.closed
			? {
					ok: false,
					code: "COMMAND_OUTCOME_UNKNOWN",
					error: t("daemon.dialogReplies.pageClosedWhileWaitingDialogInput"),
					exitCode: 3,
				}
			: original;
		const { actionId, tabId } = wait;
		this.waiting.delete(actionId);
		this.replies.delete(wait.dialog);
		next.resolve({
			result: wait.owner.receiver?.json ? wait.owner.receipt(result) : result,
		});
		// Keep only terminal metadata. Never retain prompt text or command output.
		const code = result.ok ? undefined : result.code;
		const status = result.ok
			? "completed"
			: code === "COMMAND_OUTCOME_UNKNOWN"
				? "unknown"
				: "failed";
		this.completed.set(actionId, { actionId, tabId, status, code });
		setTimeout(() => this.completed.delete(actionId), 60_000).unref();
		await sent;
	}

	actionId(dialog?: PendingDialog) {
		return dialog && this.replies.get(dialog)?.wait.actionId;
	}

	async answer(
		dialog: PendingDialog | undefined,
		json: boolean,
		respond: () => Promise<Response>,
	) {
		const reply = dialog?.waiting ? this.replies.get(dialog) : undefined;
		// PendingDialog claims the answer synchronously. Set the recipient before
		// Chrome can resume the original action or open the next dialog.
		const response = respond();
		if (reply && !dialog?.waiting && !dialog?.closed) {
			const { owner, actionId } = reply.wait;
			owner.receiver = { actionId, json };
		}
		const result = await response;
		if (!result.ok || !reply) return result;
		return receipt(await reply.next, json);
	}

	status(actionId: string, tab: string | undefined, json: boolean): Response {
		const wait = this.waiting.get(actionId);
		if (wait && (!tab || tab === wait.tabId) && wait.dialog.waiting)
			return waiting(wait, json);
		const value = wait
			? { actionId, tabId: wait.tabId, status: "running" }
			: this.completed.get(actionId);
		if (!value || (tab && value.tabId !== tab))
			return {
				ok: false,
				code: "ACTION_NOT_FOUND",
				error: t("daemon.dialogReplies.dialogActionNotFoundOrExpired"),
			};
		return json
			? jsonResponse(value)
			: {
					ok: true,
					data: t("daemon.dialogReplies.action", {
						actionId,
						tabId: value.tabId,
						status: value.status,
					}),
				};
	}
}
