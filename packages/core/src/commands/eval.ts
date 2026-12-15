import { pluginError, pluginResponse } from "@boathook/plugin-sdk";
import type { DocumentRoot } from "../browser/tabs.ts";

import type { Response } from "../ipc/protocol.ts";

export function evaluationResult(value: unknown): Response {
	if (
		typeof value === "object" ||
		typeof value === "boolean" ||
		Number.isFinite(value)
	)
		return pluginResponse(value);
	return { ok: true, data: String(value) };
}

export async function handleEval(
	page: DocumentRoot,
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
		return pluginError(err);
	}
}
