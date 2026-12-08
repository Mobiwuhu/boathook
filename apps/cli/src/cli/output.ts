import { type CommandSuccess, commandText } from "@boathook/core";
import { isCommandError } from "@boathook/plugin-sdk";

export function commandData(result: CommandSuccess): unknown {
	return result.format === "json" ? result.data : { text: result.data };
}

type OutputTarget = { json?: boolean; session?: string };

export function writeCommandResult(
	command: string,
	result: CommandSuccess,
	target: OutputTarget,
): void {
	writeResult(command, commandData(result), {
		...target,
		...(!target.json && { text: commandText(result) }),
	});
}

export function writeResult(
	command: string,
	data: unknown,
	options: OutputTarget & { text?: string },
): void {
	const output = options.json
		? JSON.stringify({ ok: true, command, session: options.session, data })
		: (options.text ?? JSON.stringify(data));
	process.stdout.write(`${output}\n`);
}

export function writeError(
	command: string,
	error: unknown,
	json?: boolean,
	session?: string,
	options?: { data?: unknown; fieldErrors?: unknown; text?: string },
): void {
	const code = isCommandError(error) ? error.code : "COMMAND_FAILED";
	const message = error instanceof Error ? error.message : String(error);
	process.exitCode = isCommandError(error) ? error.exitCode : 1;
	if (json) {
		process.stdout.write(
			`${JSON.stringify({
				ok: false,
				command,
				session,
				data: options?.data,
				error: { code, message, fieldErrors: options?.fieldErrors },
			})}\n`,
		);
	} else {
		process.stderr.write(options?.text ?? `${code}: ${message}\n`);
	}
}
