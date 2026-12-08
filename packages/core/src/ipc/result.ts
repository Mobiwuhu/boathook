import type {
	CommandFailure,
	Response as PluginResponse,
} from "@boathook/plugin-sdk";

type TextSuccess = { ok: true; data: string; format?: never };
type JsonSuccess<Data = unknown> = {
	ok: true;
	format: "json";
	data: Data;
	space?: number;
};

export type CommandSuccess = TextSuccess | JsonSuccess;
export type Response = CommandSuccess | CommandFailure;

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

export function pluginResult(response: PluginResponse): Response {
	if (!response.ok) return response;
	try {
		// API v2 plugin handlers return serialized JSON or display text.
		return jsonResponse(JSON.parse(response.data));
	} catch {
		return response;
	}
}

export function toPluginResult(response: Response): PluginResponse {
	return response.ok ? { ok: true, data: commandText(response) } : response;
}
