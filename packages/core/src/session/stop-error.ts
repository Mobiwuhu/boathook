import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import type { ShutdownFailure } from "../ipc/protocol.ts";

export class SessionStopError extends CommandError {
	constructor(
		message: string,
		readonly data: ShutdownFailure & { state: "stopped" },
	) {
		super(
			"STOP_FAILED",
			t("session.recovery.sessionStopped", {
				checkpoint: data.checkpoint,
				message,
			}),
			1,
		);
	}
}
