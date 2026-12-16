import { z } from "incur";

export const modelOptions = z.object({
	model: z.string().trim().min(1).optional(),
	provider: z.enum(["openai", "anthropic"]).optional(),
	baseUrl: z.url({ protocol: /^https?$/ }).optional(),
});
export function resolveModel({
	model,
	provider,
	baseUrl,
}: z.output<typeof modelOptions>) {
	if (baseUrl && provider === "anthropic")
		throw Error("--base-url requires the OpenAI-compatible provider.");
	const resolvedProvider = provider ?? (baseUrl ? "openai" : "anthropic");
	const key =
		resolvedProvider === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY";
	return {
		model:
			model ??
			(resolvedProvider === "openai" ? "gpt-4o" : "claude-sonnet-4-20250514"),
		resolvedProvider,
		baseUrl: baseUrl ?? process.env.OPENAI_BASE_URL,
		key,
	};
}
export type ModelSettings = ReturnType<typeof resolveModel>;
