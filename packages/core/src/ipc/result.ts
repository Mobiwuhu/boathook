import type {
	CommandFailure,
	CommandSuccess,
	JsonSuccess,
} from "@boathook/plugin-sdk";

export type { CommandSuccess } from "@boathook/plugin-sdk";
export type ContentSource = {
	mediaType: string;
} & (
	| { kind: "page"; tabId: string; origin?: string; field?: "observation" }
	| { kind: "http"; tabId?: never; origin: string; field?: never }
);

export type OutputBudget = {
	truncated: true;
	characters: number;
	start: number;
	end: number;
	next?: { token: string; offset: number };
	atomic?: true;
};

export type ReceiptOptions = {
	content?: ContentSource[];
	output?: OutputBudget;
};

export type Response = (
	| CommandSuccess
	| (CommandFailure & { report?: CommandSuccess })
) &
	ReceiptOptions;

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

export function markContentText(
	data: string,
	sources: ContentSource[],
): string {
	const labels = sources.map(({ tabId, origin, mediaType, field }) =>
		[tabId, origin, mediaType, field].filter(Boolean).join(" "),
	);
	// Every line remains inside the payload, including page-controlled marker lookalikes.
	const quoted = data
		.split("\n")
		.map(
			(line) =>
				"> " +
				line.replace(
					// biome-ignore lint/suspicious/noControlCharactersInRegex: Quotes terminal and directional controls.
					/[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g,
					(char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
				),
		)
		.join("\n");
	return `[boathook page content ${labels.join(", ")}]\n${quoted}\n[/boathook page content]`;
}
