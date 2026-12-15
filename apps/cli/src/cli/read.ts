import { markContentText, readHttpDocument } from "@boathook/core";
import { CommandError } from "@boathook/plugin-sdk";
import { writeResult } from "./output.ts";
import type { ParsedArgs } from "./parse.ts";

function invalid(message: string): never {
	throw new CommandError("INVALID_ARGUMENTS", message, 2);
}

// An explicit URL never inherits a default session or sends credentials to a document source.
export async function runHttpRead(
	input: Record<string, unknown>,
	args: ParsedArgs,
) {
	if (input.url === undefined) {
		if (input.raw || input.requireMd || input.llms !== undefined)
			invalid("--raw, --require-md and --llms require a URL.");
		return false;
	}
	const {
		session,
		draft,
		tab,
		snapshotId,
		observe,
		inputHold,
		timeout,
		json,
		contentBoundaries,
		maxOutput,
	} = args;
	if (session || draft || tab || snapshotId || observe || inputHold)
		invalid("Browser selectors cannot target an HTTP document read.");
	if (input.outline || input.filter !== undefined)
		invalid("Use --outline and --filter with the rendered document read.");
	if (maxOutput !== undefined)
		invalid("--max-output requires a session for continuation.");
	if (contentBoundaries && !json && input.raw)
		invalid("Use --json to include content boundaries with raw text.");
	const result = await readHttpDocument(input, timeout);
	const content = contentBoundaries
		? [
				{
					kind: "http" as const,
					origin: new URL(result.url).origin,
					mediaType: result.contentType,
				},
			]
		: undefined;
	if (!json && input.raw) process.stdout.write(result.content);
	else
		writeResult("read", result, {
			json,
			content,
			text:
				content && !json
					? markContentText(result.content, content)
					: result.content,
		});
	return true;
}
