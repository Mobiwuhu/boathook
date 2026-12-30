import { expect, mock, test } from "bun:test";
import type { Dialog } from "playwright";
import { PendingDialog } from "../../packages/core/src/browser/dialogs.ts";
import { answerDialog } from "../../packages/core/src/commands/dialog.ts";
import { ActionProgress } from "../../packages/core/src/daemon/action-result.ts";
import { DialogReplies } from "../../packages/core/src/daemon/dialog-replies.ts";
import {
	jsonResponse,
	type Response,
} from "../../packages/core/src/ipc/result.ts";

test.each([
	true,
	false,
])("only the winning answer selects a delayed action receipt (json=%s)", async (json) => {
	const replies = new DialogReplies();
	const accept = mock(async () => {});
	const dialog = new PendingDialog({
		type: () => "confirm",
		message: () => "private",
		accept,
	} as unknown as Dialog);
	const progress = new ActionProgress(true);
	progress.bind("tab");
	progress.start();
	const send = mock(async (_response: Response) => {});
	const timeout: Response = {
		ok: false,
		code: "COMMAND_TIMEOUT",
		error: "timeout",
	};
	const result = {
		action: { id: "original" },
		result: false,
		observation: { status: "user-value" },
	};
	const serving = replies.serve(!json, send, async (notice) => {
		notice("tab", dialog, progress);
		await dialog.settled;
		progress.confirm(jsonResponse(result), new AbortController().signal);
		progress.observing("tab");
		// A JSON initiator normally asks for a failure report after execution.
		return !json ? progress.receipt(timeout) : timeout;
	});
	const actionId = replies.actionId(dialog);
	if (!actionId) throw new Error("missing action ID");
	const answer = (format: boolean) =>
		replies.answer(dialog, format, () =>
			answerDialog(dialog, { action: "accept" }, format),
		);
	const winner = answer(json);
	expect(await answer(!json)).toMatchObject({ ok: false });
	const response = await winner;
	await serving;
	expect(accept).toHaveBeenCalledTimes(1);
	expect(send).toHaveBeenCalledTimes(1);
	if (json)
		expect(response).toMatchObject({
			ok: false,
			code: "COMMAND_TIMEOUT",
			report: {
				kind: "action",
				data: {
					action: { id: actionId, tabId: "tab", status: "completed" },
					result,
					observation: { tabId: "tab", status: "timeout" },
				},
			},
		});
	else expect(response).toEqual(timeout);
	expect(JSON.stringify(replies.status(actionId, "tab", true))).not.toMatch(
		/private|user-value/,
	);
});
