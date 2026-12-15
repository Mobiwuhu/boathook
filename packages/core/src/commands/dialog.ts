import type {
	DialogAnswer,
	PageDialogs,
	PendingDialog,
} from "../browser/dialogs.ts";
import type { Request, Response } from "../ipc/protocol.ts";
import { jsonResponse } from "../ipc/result.ts";

export function readDialogInput({
	cmd,
	args,
}: Request):
	| { action: "status"; actionId?: string }
	| (DialogAnswer & { dialogId?: string })
	| undefined {
	if (cmd !== "dialog") return;
	const [action, text] = args;
	if (action === "status") return { action, actionId: args[2] };
	const dialogId = args.at(-2) === "--dialog-id" ? args.at(-1) : undefined;
	if (action === "accept")
		return {
			action,
			text: text === "--dialog-id" ? undefined : text,
			dialogId,
		};
	if (action === "dismiss") return { action, dialogId };
}

export function dialogStatus(
	dialogs: PageDialogs,
	json = false,
	actionId?: string,
): Response {
	const { pending, autoMode } = dialogs;
	if (json)
		return jsonResponse({
			autoMode,
			waitingForDialog: !!pending,
			actionId,
			dialogId: pending?.id,
			type: pending?.type,
			message: pending?.message,
		});
	return {
		ok: true,
		data: pending
			? `Pending ${pending.type} dialog: "${pending.message}"`
			: `No pending dialog. Auto-mode: ${autoMode}`,
	};
}

export async function answerDialog(
	pending: PendingDialog | undefined,
	answer: DialogAnswer,
): Promise<Response> {
	const result = pending?.answer(answer);
	if (!pending || !result) return { ok: false, error: "No pending dialog." };
	await result;
	const outcome = answer.action === "accept" ? "accepted" : "dismissed";
	return { ok: true, data: `Dialog ${outcome}: "${pending.message}"` };
}

export function configureDialogs(state: PageDialogs, args: string[]): Response {
	const subcommand = args[0];
	switch (subcommand) {
		case "auto-accept":
			state.autoMode = "accept";
			return { ok: true, data: "Dialog auto-mode set to accept." };
		case "auto-dismiss":
			state.autoMode = "dismiss";
			return { ok: true, data: "Dialog auto-mode set to dismiss." };
		case "auto-off":
			state.autoMode = "none";
			return { ok: true, data: "Dialog auto-mode disabled." };
		default:
			return {
				ok: false,
				error:
					"Usage: boathook --session NAME dialog <accept|dismiss|status|auto-accept|auto-dismiss|auto-off>",
			};
	}
}
