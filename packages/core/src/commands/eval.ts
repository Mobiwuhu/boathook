import { t } from "@boathook/i18n";
import {
	CommandError,
	pluginError,
	pluginResponse,
} from "@boathook/plugin-sdk";
import type { DocumentRoot } from "../browser/tabs.ts";

import type { Response } from "../ipc/protocol.ts";
import type { ReadCliInput } from "./definitions/definition.ts";

const EVAL_SOURCE_LIMIT = 128 * 1024;

export const evalStdin: ReadCliInput = async (input, stdin) => {
	if (input.stdin !== true) return;
	if (input.expression !== undefined)
		throw invalidSource(t("commands.eval.chooseAnExpressionOrStdin"));
	const decoder = new TextDecoder("utf-8", { fatal: true });
	const source: string[] = [];
	let total = 0;
	try {
		for await (const chunk of stdin.stream()) {
			total += chunk.byteLength;
			if (total > EVAL_SOURCE_LIMIT)
				throw new CommandError(
					"INVALID_ARGUMENTS",
					t("commands.eval.evalSourceExceedsKib"),
					2,
				);
			source.push(decoder.decode(chunk, { stream: true }));
		}
		source.push(decoder.decode());
	} catch (error) {
		if (error instanceof CommandError) throw error;
		throw new CommandError(
			"INVALID_ARGUMENTS",
			t("commands.eval.couldNotReadUtfEvalExpression"),
			2,
		);
	}
	delete input.stdin;
	input.expression = [source.join("")];
};

export function evalArguments(args: string[], stdin: boolean) {
	if (stdin)
		throw invalidSource(t("commands.eval.stdinOnlyAvailableInCliSupply"));
	const source = args.join(" ");
	if (!source.trim())
		throw invalidSource(t("commands.eval.missingExpressionRunHelpEvalUsage"));
	if (Buffer.byteLength(source) > EVAL_SOURCE_LIMIT)
		throw invalidSource(t("commands.eval.evalSourceExceedsKib"));
	return [source];
}

function invalidSource(message: string) {
	return new CommandError("INVALID_ARGUMENTS", message, 2);
}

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
	const expression = args.join(" ");

	if (!expression.trim()) {
		return {
			ok: false,
			error: t("commands.eval.missingExpressionUsageSessionNameEval"),
		};
	}

	try {
		const result = await page.evaluate(expression);
		return evaluationResult(result);
	} catch (err) {
		return pluginError(err);
	}
}
