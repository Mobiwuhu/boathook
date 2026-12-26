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

export async function writeCommandResponse(
	command: string,
	response: Response,
	target: OutputTarget,
	failureCode = "COMMAND_FAILED",
): Promise<boolean> {
	if (response.ok) {
		const line = formatResult(command, commandData(response), {
			...target,
			attachments: response.attachments,
			...(!target.json && { text: commandText(response) }),
		});
		// Wait for the actual receipt, including a large pipe write, before handing
		// control back to a caller that can dispatch another command.
		try {
			await Bun.write(Bun.stdout, line);
			return true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EPIPE") throw error;
			process.exitCode = 1;
			return false;
		}
	}
	const error = new CommandError(
		response.code ?? failureCode,
		response.error,
		response.exitCode ?? 1,
	);
	if (response.report && !target.json) {
		process.stdout.write(
			/* i18n-technical: Emit already formatted report */ `${commandText(response.report)}\n`,
		);
		// A structured receipt can describe a completed action without explaining
		// a subsequent cleanup failure. Only text reports stand on their own.
		if (response.report.format !== "json") {
			process.exitCode = error.exitCode;
			return false;
		}
	}
	writeError(command, error, target.json, target.session, {
		data: response.report && commandData(response.report),
		details: response.details,
		attachments: response.attachments,
	});
	return false;
}

function formatResult(
	command: string,
	data: unknown,
	options: OutputTarget & OutputDetails,
) {
	const output = options.json
		? JSON.stringify({
				ok: true,
				command,
				session: options.session,
				data,
				attachments: options.attachments,
			})
		: (options.text ?? JSON.stringify(data));
	return `${output}\n`;
}

export function writeResult(
	command: string,
	data: unknown,
	options: OutputTarget & OutputDetails,
): void {
	process.stdout.write(formatResult(command, data, options));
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
