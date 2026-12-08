import type { Page } from "playwright";
import type { Response } from "../ipc/protocol.ts";
import { jsonResponse } from "../ipc/result.ts";

export function evaluationResult(value: unknown): Response {
	if (
		typeof value === "object" ||
		typeof value === "boolean" ||
		Number.isFinite(value)
	)
		return jsonResponse(value);
	return { ok: true, data: String(value) };
}

export async function handleEval(
	page: Page,
	args: string[],
): Promise<Response> {
	const expression = args.join(" ").trim();

	if (!expression) {
		return {
			ok: false,
			error:
				"Missing expression. Usage: boathook --session NAME eval <expression>",
		};
	}

	try {
		const result = await page.evaluate(expression);
		return evaluationResult(result);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return { ok: false, error: message };
	}
}
