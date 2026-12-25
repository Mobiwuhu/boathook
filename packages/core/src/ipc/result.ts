import {
	CommandError,
	type CommandFailure,
	type CommandSuccess,
	type JsonSuccess,
	pluginError,
} from "@boathook/plugin-sdk";

export type { CommandSuccess } from "@boathook/plugin-sdk";
export type Response =
	| CommandSuccess
	| (CommandFailure & {
			report?: CommandSuccess;
			details?: Record<string, unknown>;
	  });

// Only explicitly published fields cross the socket. Never copy arbitrary error properties.
export class DetailedCommandError extends CommandError {
	constructor(
		code: string,
		message: string,
		readonly details: Record<string, unknown>,
	) {
		super(code, message);
	}
}

export function errorResponse(error: unknown): Response {
	const response = pluginError(error);
	if (!response.ok && error instanceof DetailedCommandError)
		return { ...response, details: error.details };
	return response;
}

export function jsonResponse<Data>(
	data: Data,
	space?: number,
): JsonSuccess<Data | null> {
	return {
		ok: true,
		format: "json",
		data:
			typeof data === "function" || typeof data === "symbol"
				? null
				: (data ?? null),
		...(space !== undefined && { space }),
	};
}

export function commandText(result: CommandSuccess): string {
	return result.format === "json"
		? (JSON.stringify(result.data, null, result.space) ?? "null")
		: result.data;
}
