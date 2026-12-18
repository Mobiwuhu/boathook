import { t } from "@boathook/i18n";
import { pluginError } from "@boathook/plugin-sdk";
import type { Page } from "playwright";
import type { Response } from "../ipc/protocol.ts";
import { evaluationResult } from "./eval.ts";

export async function handlePageEval(
	page: Page,
	args: string[],
): Promise<Response> {
	const expression = args.join(" ").trim();

	if (!expression) {
		return {
			ok: false,
			error: t("commands.pageEval.missingExpressionUsageSessionNamePage"),
		};
	}

	// Only fall back to the unwrapped form when *construction* fails
	// (statements that can't be parenthesized). Falling back on runtime
	// errors would re-execute side-effectful code a second time.
	let fn: (page: Page) => Promise<unknown>;
	try {
		fn = new AsyncFunction("page", `return (${expression});`);
	} catch {
		try {
			fn = new AsyncFunction("page", expression);
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			return { ok: false, error: message };
		}
	}

	try {
		const result = await fn(page);
		return evaluationResult(result);
	} catch (err) {
		return pluginError(err);
	}
}

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
