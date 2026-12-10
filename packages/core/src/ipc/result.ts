import type {
	CommandFailure,
	CommandSuccess,
	JsonSuccess,
} from "@boathook/plugin-sdk";

export type { CommandSuccess } from "@boathook/plugin-sdk";
export type Response =
	| CommandSuccess
	| (CommandFailure & { report?: CommandSuccess });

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
