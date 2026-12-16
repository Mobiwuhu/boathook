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
		throw invalidSource("Choose an expression or --stdin.");
	const decoder = new TextDecoder("utf-8", { fatal: true });
	const source: string[] = [];
	let total = 0;
	try {
		for await (const chunk of stdin.stream()) {
			total += chunk.byteLength;
			if (total > EVAL_SOURCE_LIMIT)
				throw new CommandError(
					"INVALID_ARGUMENTS",
					"The eval source exceeds 128 KiB.",
					2,
				);
			source.push(decoder.decode(chunk, { stream: true }));
		}
		source.push(decoder.decode());
	} catch (error) {
		if (error instanceof CommandError) throw error;
		throw new CommandError(
			"INVALID_ARGUMENTS",
			"Could not read a UTF-8 eval expression from standard input.",
			2,
		);
	}
	delete input.stdin;
	input.expression = [source.join("")];
};

export function evalArguments(args: string[], stdin: boolean) {
	if (stdin)
		throw invalidSource(
			"--stdin is only available in the CLI. Supply an expression in Flow or socket calls.",
		);
	const source = args.join(" ");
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
