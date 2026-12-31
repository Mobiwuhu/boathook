import {
	type CommandSuccess,
	commandText,
	type Response,
	SessionStopError,
} from "@boathook/core/client";
import { t } from "@boathook/i18n";
import { CommandError, isCommandError } from "@boathook/plugin-sdk";

function commandData(result: CommandSuccess): unknown {
	return result.format === "json" ? result.data : { text: result.data };
}

function failureExitCode(code: number): number {
	return Number.isInteger(code) && code > 0 && code <= 255 ? code : 1;
}

function writeStdout(line: string): Promise<void> {
	return new Promise((resolve, reject) => {
		let settled = false;
		const finish = (error?: Error | null) => {
			if (settled) return;
			settled = true;
			process.stdout.off("error", onError);
			if (error) reject(error);
			else resolve();
		};
		const onError = (error: Error) => finish(error);
		process.stdout.on("error", onError);
		try {
			process.stdout.write(line, (error) => finish(error));
		} catch (error) {
			finish(error as Error);
		}
	});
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
			kind: response.kind,
			attachments: response.attachments,
			...(!target.json && { text: commandText(response) }),
		});
		// Wait for the actual receipt, including a large pipe write, before handing
		// control back to a caller that can dispatch another command. Use
		// process.stdout.write instead of Bun.write(Bun.stdout, ...): when stderr
		// is merged into stdout (`2>&1 | ...`), initializing Bun's stderr flips
		// the shared pipe fd to O_NONBLOCK and Bun.write spins forever on EAGAIN
		// once the kernel pipe buffer fills.
		try {
			await writeStdout(line);
			return true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EPIPE") throw error;
			process.exitCode = 1;
			return false;
		}
	}
	const error = new CommandError(
		response.code || failureCode,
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
			process.exitCode = failureExitCode(error.exitCode);
			return false;
		}
	}
	writeError(command, error, target.json, target.session, {
		kind: response.report?.kind,
		data: response.report && commandData(response.report),
		details: response.details,
		attachments: response.attachments,
	});
	return false;
}

function formatResult(
	command: string,
	data: unknown,
	options: OutputTarget & OutputDetails & { kind?: CommandSuccess["kind"] },
) {
	const output = options.json
		? JSON.stringify({
				ok: true,
				kind: options.kind ?? "result",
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
		kind?: "action";
		data?: unknown;
		fieldErrors?: unknown;
		details?: Record<string, unknown>;
	},
): void {
	const failure = isCommandError(error) ? error : undefined;
	const code = failure?.code || "COMMAND_FAILED";
	const message =
		(error instanceof Error ? error.message : String(error)) ||
		t("cli.output.commandFailed", { command });
	process.exitCode = failureExitCode(failure?.exitCode ?? 1);
	if (json) {
		process.stdout.write(
			/* i18n-technical: Emit the JSON error envelope */ `${JSON.stringify({
				ok: false,
				kind: options?.kind ?? "result",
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
