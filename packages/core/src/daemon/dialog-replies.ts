import { randomUUID } from "node:crypto";
import { t } from "@boathook/i18n";
import type { PendingDialog } from "../browser/dialogs.ts";
import { jsonResponse, type Response } from "../ipc/result.ts";
import { completedAction } from "./action-result.ts";

export type DialogNotice = (tabId: string, dialog: PendingDialog) => void;

type Action = { actionId: string; tabId: string };
type Wait = Action & { dialog: PendingDialog };
type Update = Wait | (Action & { result: Response });

function receipt(update: Update, json: boolean): Response {
	const { actionId, tabId } = update;
	if ("dialog" in update) {
		const { id: dialogId, type, message } = update.dialog;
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
	const { result } = update;
	if (!result.ok) return result;
	return completedAction(result, json, { actionId, tabId });
}

// An early reply changes the recipient, never the lifetime of the scheduled
// operation. A dialog owns exactly one promise for the next update.
export class DialogReplies {
	private readonly replies = new WeakMap<
		PendingDialog,
		{ actionId: string; next: Promise<Update> }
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
		const original = await run((tabId, dialog) => {
			if (done || !dialog.waiting) return;
			const actionId = wait?.actionId ?? `a-${randomUUID()}`;
			if (wait) this.replies.delete(wait.dialog);
			wait = { actionId, tabId, dialog };
			this.waiting.set(actionId, wait);
			if (next) next.resolve(wait);
			else sent = send(receipt(wait, json));
			next = Promise.withResolvers<Update>();
			this.replies.set(dialog, { actionId, next: next.promise });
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
		next.resolve({ actionId, tabId, result });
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
		return dialog && this.replies.get(dialog)?.actionId;
	}

	async answer(
		dialog: PendingDialog | undefined,
		json: boolean,
		respond: () => Promise<Response>,
	) {
		const next = dialog && this.replies.get(dialog)?.next;
		const result = await respond();
		if (!result.ok || !next) return result;
		return receipt(await next, json);
	}

	status(actionId: string, tab: string | undefined, json: boolean): Response {
		const wait = this.waiting.get(actionId);
		if (wait && (!tab || tab === wait.tabId) && wait.dialog.waiting)
			return receipt(wait, json);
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
