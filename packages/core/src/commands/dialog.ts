import type { DialogState } from "../browser/tabs.ts";
import type { Response } from "../ipc/protocol.ts";

export async function handleDialog(
	state: DialogState,
	args: string[],
): Promise<Response> {
	const subcommand = args[0];

	if (!subcommand) {
		return {
			ok: false,
			error:
				"Usage: boathook --session NAME dialog <accept|dismiss|status|auto-accept|auto-dismiss|auto-off>",
		};
	}

	switch (subcommand) {
		case "accept":
		case "dismiss": {
			const dialog = state.pending;
			if (!dialog) {
				return { ok: false, error: "No pending dialog." };
			}
			state.pending = null;
			const msg = dialog.message();
			if (subcommand === "accept") {
				await dialog.accept(args[1]);
				return { ok: true, data: `Dialog accepted: "${msg}"` };
			}
			await dialog.dismiss();
			return { ok: true, data: `Dialog dismissed: "${msg}"` };
		}
		case "status": {
			if (state.pending) {
				return {
					ok: true,
					data: `Pending ${state.pending.type()} dialog: "${state.pending.message()}"`,
				};
			}
			return {
				ok: true,
				data: `No pending dialog. Auto-mode: ${state.autoMode}`,
			};
		}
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
				error: `Unknown dialog subcommand: ${subcommand}. Use accept, dismiss, status, auto-accept, auto-dismiss, or auto-off.`,
			};
	}
}
