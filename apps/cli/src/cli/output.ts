import {
	type CommandSuccess,
	commandText,
	markContentText,
	type ReceiptOptions,
	type Response,
	SessionStopError,
} from "@boathook/core";
import { CommandError, isCommandError } from "@boathook/plugin-sdk";

function commandData(result: CommandSuccess): unknown {
	return result.format === "json" ? result.data : { text: result.data };
}

type OutputTarget = { json?: boolean; session?: string };

type OutputDetails = Pick<Response, "attachments"> &
	ReceiptOptions & { text?: string };

function resultText(
	value: string,
	response: ReceiptOptions,
	session?: string,
): string {
	const { content, output } = response;
	const data =
		value && content?.length ? markContentText(value, content) : value;
	if (!output) return data;
	const lines = [data, ""].filter(Boolean);
	if (output.atomic)
		lines.push(
			`[Output has ${output.characters} characters and requires a complete read.]`,
		);
	else
		lines.push(
			`[Output range ${output.start}–${output.end} of ${output.characters} characters.]`,
		);
	if (output.next && session) {
		const offset = output.next.offset ? ` --offset ${output.next.offset}` : "";
		lines.push(
			`Continue: boathook --session ${session} output read ${output.next.token}${offset}`,
		);
	} else if (output.end < output.characters) {
		lines.push("The rest of this output could not be retained.");
	}
	return lines.join("\n");
}

export function writeCommandResponse(
	command: string,
	response: Response,
	target: OutputTarget,
	failureCode = "COMMAND_FAILED",
): void {
	const { attachments, content, output } = response;
	const metadata = { attachments, content, output };
	if (response.ok) {
		writeResult(command, commandData(response), {
			...target,
			...metadata,
			...(!target.json && {
				text: resultText(commandText(response), response, target.session),
			}),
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
			`${resultText(commandText(response.report), response, target.session)}\n`,
		);
		return;
	}
	writeError(command, error, target.json, target.session, {
		data: response.report && commandData(response.report),
		...metadata,
		...(!target.json &&
			(content || output) && {
				text: `${error.code}\n${resultText(response.error, response, target.session)}\n`,
			}),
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
				content: options.content,
				output: options.output,
			})
		: (options.text ?? JSON.stringify(data));
	process.stdout.write(`${output}\n`);
}

export function writeError(
	command: string,
	error: unknown,
	json?: boolean,
	session?: string,
	options?: OutputDetails & { data?: unknown; fieldErrors?: unknown },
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
				data: error instanceof SessionStopError ? error.data : options?.data,
				attachments: options?.attachments,
				content: options?.content,
				output: options?.output,
				error: { code, message, fieldErrors: options?.fieldErrors },
			})}\n`,
		);
	} else {
		process.stderr.write(options?.text ?? `${code}: ${message}\n`);
	}
}
