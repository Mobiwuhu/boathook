import type {
	CommandFailure,
	Response as PluginResponse,
} from "@boathook/plugin-sdk";

export type CommandSuccess = { ok: true; data: string; format?: "json" };
export type Response = CommandSuccess | CommandFailure;

export function jsonResponse(data: unknown, space?: number): CommandSuccess {
	return encodedJsonResponse(JSON.stringify(data, null, space) ?? "null");
}

export function encodedJsonResponse(data: string): CommandSuccess {
	return { ok: true, format: "json", data };
}

export function pluginResult(response: PluginResponse): Response {
	if (!response.ok) return response;
	if ("format" in response && response.format === "json")
		return encodedJsonResponse(response.data);
	try {
		// API v2 plugin handlers return serialized JSON or display text.
		JSON.parse(response.data);
		return encodedJsonResponse(response.data);
	} catch {
		return response;
	}
}
