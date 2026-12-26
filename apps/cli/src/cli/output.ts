import {
	type CommandSuccess,
	commandText,
	type Response,
	SessionStopError,
} from "@boathook/core/client";
import { CommandError, isCommandError } from "@boathook/plugin-sdk";

function commandData(result: CommandSuccess): unknown {
	return result.format === "json" ? result.data : { text: result.data };
}

type OutputTarget = { json?: boolean; session?: string };

type OutputDetails = Pick<Response, "attachments"> & { text?: string };

export function writeCommandResponse(
	command: string,
	response: Response,
	target: OutputTarget,
	failureCode = "COMMAND_FAILED",
): void {
	if (response.ok) {
		writeResult(command, commandData(response), {
			...target,
			attachments: response.attachments,
			...(!target.json && { text: commandText(response) }),
		});
		return;
	}
	const error = new CommandError(
		response.code ?? failureCode,
		response.error,
		response.exitCode ?? 1,
	);
	if (response.report && !target.json) {
		process.exitCode = error.exitCode;
		process.stdout.write(
			/* i18n-technical: Emit already formatted report */ `${commandText(response.report)}\n`,
		);
		return;
	}
	writeError(command, error, target.json, target.session, {
		data: response.report && commandData(response.report),
		details: response.details,
		attachments: response.attachments,
	});
}

export function writeResult(
	command: string,
	data: unknown,
	options: OutputTarget & OutputDetails,
): void {
	const output = options.json
		? JSON.stringify({
				ok: true,
				command,
				session: options.session,
				data,
				attachments: options.attachments,
			})
		: (options.text ?? JSON.stringify(data));
	process.stdout.write(
		/* i18n-technical: Emit already formatted command response */ `${output}\n`,
	);
}

export function writeError(
	command: string,
	error: unknown,
	json?: boolean,
	session?: string,
	options?: OutputDetails & {
		data?: unknown;
		fieldErrors?: unknown;
		details?: Record<string, unknown>;
	},
): void {
	const code = isCommandError(error) ? error.code : "COMMAND_FAILED";
	const message = error instanceof Error ? error.message : String(error);
	process.exitCode = isCommandError(error) ? error.exitCode : 1;
	if (json) {
		process.stdout.write(
			/* i18n-technical: Emit the JSON error envelope */ `${JSON.stringify({
				ok: false,
				command,
				session,
				data: error instanceof SessionStopError ? error.data : options?.data,
				attachments: options?.attachments,
				error: {
					code,
					message,
					details: options?.details,
					fieldErrors: options?.fieldErrors,
				},
			})}\n`,
		);
	} else {
		process.stderr.write(
			options?.text ??
				/* i18n-technical: Stable error line format */ `${code}: ${message}\n`,
		);
	}
}
