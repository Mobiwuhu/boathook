import {
	CommandError,
	pluginError,
	pluginResponse,
} from "@boathook/plugin-sdk";
import type { DocumentRoot } from "../browser/tabs.ts";

import type { Response } from "../ipc/protocol.ts";

export const EVAL_SOURCE_LIMIT = 128 * 1024;

export function evalArguments(
	args: string[],
	options: { stdin: boolean; base64?: string },
) {
	if (options.stdin)
		throw invalidSource(
			"--stdin is only available in the CLI. Supply an expression in Flow or socket calls.",
		);
	if (options.base64 !== undefined && args.length)
		throw invalidSource("Choose a positional expression or --base64.");
	const source =
		options.base64 === undefined
			? args.join(" ")
			: decodeBase64(options.base64);
	if (!source.trim())
		throw invalidSource(
			"Missing expression. Run 'boathook help eval' for usage.",
		);
	if (Buffer.byteLength(source) > EVAL_SOURCE_LIMIT)
		throw invalidSource("The eval source exceeds 128 KiB.");
	return [source];
}

function invalidSource(message: string) {
	return new CommandError("INVALID_ARGUMENTS", message, 2);
}

function decodeBase64(value: string) {
	if (value.length > Math.ceil(EVAL_SOURCE_LIMIT / 3) * 4)
		throw invalidSource("The eval source exceeds 128 KiB.");
	const decoded = Buffer.from(value, "base64");
	const canonical = decoded.toString("base64");
	if (value !== canonical && value !== canonical.replaceAll("=", ""))
		throw invalidSource("Expected a valid Base64 expression.");
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(decoded);
	} catch {
		throw invalidSource("The Base64 expression must decode as UTF-8.");
	}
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
