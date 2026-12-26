import { t } from "@boathook/i18n";
import type {
	DialogAnswer,
	PageDialogs,
	PendingDialog,
} from "../browser/dialogs.ts";
import type { Request, Response } from "../ipc/protocol.ts";
import { jsonResponse } from "../ipc/result.ts";

export type DialogInput =
	| { action: "status"; actionId?: string }
	| (DialogAnswer & { dialogId?: string });

export function dialogStatus(
	dialogs: PageDialogs,
	{ json, tabId }: Pick<Request, "json"> & { tabId: string },
	actionId?: string,
): Response {
	const { pending, autoMode } = dialogs;
	if (json)
		return jsonResponse({
			autoMode,
			tabId,
			waitingForDialog: !!pending,
			actionId,
			dialogId: pending?.id,
			type: pending?.type,
			message: pending?.message,
		});
	return {
		ok: true,
		data: pending
			? t("commands.dialog.pendingDialog", {
					type: pending.type,
					message: pending.message,
				})
			: t("commands.dialog.noPendingDialogAutoMode", { autoMode }),
	};
}

export async function answerDialog(
	pending: PendingDialog | undefined,
	answer: DialogAnswer,
	json = false,
): Promise<Response> {
	const result = pending?.answer(answer);
	if (!pending || !result)
		return { ok: false, error: t("commands.dialog.noPendingDialog") };
	await result;
	if (json)
		return jsonResponse({
			dialogId: pending.id,
			type: pending.type,
			action: answer.action,
		});
	const { message } = pending;
	return {
		ok: true,
		data:
			answer.action === "accept"
				? t("commands.dialog.accepted", { message })
				: t("commands.dialog.dismissed", { message }),
	};
}

export function configureDialogs(
	state: PageDialogs,
	autoMode: PageDialogs["autoMode"],
	json: boolean | undefined,
	tabId: string,
): Response {
	state.autoMode = autoMode;
	if (json) return jsonResponse({ tabId, autoMode });
	return {
		ok: true,
		data:
			autoMode === "none"
				? t("commands.dialog.dialogAutoModeDisabled")
				: t("commands.dialog.dialogAutoModeSet", { autoMode }),
	};
}
