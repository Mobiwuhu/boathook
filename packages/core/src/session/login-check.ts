import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import { z } from "incur";
import type { LoginCheck } from "../config/session.ts";
import { sessionRequest } from "./request.ts";

const checkResult = z.object({
	state: z.enum([
		"ready",
		"in_progress",
		"needs_user_auth",
		"expired",
		"failed",
	]),
});

export async function checkLogin(session: string, check: LoginCheck) {
	const response = await sessionRequest(session, {
		command: "run-code",
		input: {
			filename: check.check,
			...(check.input === undefined
				? {}
				: { inputJson: JSON.stringify(check.input) }),
		},
	});
	if (!response.ok || !("data" in response))
		throw new CommandError(
			"LOGIN_CHECK_FAILED",
			t("session.loginCheck.loginCheckScriptExecutionFailedPlease"),
			1,
		);
	const parsed = checkResult.safeParse(response.data);
	if (!parsed.success)
		throw new CommandError(
			"LOGIN_CHECK_FAILED",
			t("session.loginCheck.loginCheckShouldReturnAnObject"),
			1,
		);
	return parsed.data.state;
}

export async function requireLogin(
	session: string,
	check: LoginCheck,
): Promise<void> {
	const state = await checkLogin(session, check);
	if (state !== "ready")
		throw new CommandError(
			"NEEDS_LOGIN",
			t("session.loginCheck.sessionLoginCheckReturnedPleaseRetry", {
				session,
				state,
			}),
			4,
		);
}
