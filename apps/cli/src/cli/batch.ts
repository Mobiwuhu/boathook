import { BUILTIN_COMMANDS } from "@boathook/core/client";
import { withLocalConfig } from "@boathook/core/config";
import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import { pluginIdSchema } from "@boathook/plugin-sdk/manifest";
import { executeBrowser } from "./browser.ts";
import { local } from "./local.ts";
import { type BatchTarget, parseCommandLine } from "./parse.ts";

const maxLineBytes = 1024 * 1024;
function invalidLine(): never {
	throw new CommandError("INVALID_ARGUMENTS", t("cli.batch.invalidLine"), 2);
}

// Limit bytes before decoding. A malformed later row cannot cancel an earlier one.
async function* lines() {
	const line = Buffer.allocUnsafe(maxLineBytes);
	let length = 0,
		seen = false;
	for await (const chunk of Bun.stdin.stream()) {
		let start = 0;
		while (start < chunk.length) {
			const lf = chunk.indexOf(10, start);
			const end = lf < 0 ? chunk.length : lf;
			if (length + end - start > line.length) invalidLine();
			line.set(chunk.subarray(start, end), length);
			length += end - start;
			if (lf < 0) break;
			seen = true;
			yield line.subarray(0, length);
			length = 0;
			start = lf + 1;
		}
	}
	if (length || !seen) yield line.subarray(0, length);
}

export function parseBatchLine(line: Uint8Array, target: BatchTarget) {
	let argv: unknown;
	try {
		argv = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(line));
	} catch {
		return invalidLine();
	}
	if (
		!Array.isArray(argv) ||
		!argv.length ||
		argv.some((word) => typeof word !== "string")
	)
		invalidLine();
	const { parsed, help, operands } = parseCommandLine(argv, target);
	const { cmd } = parsed;
	if (
		help ||
		!(
			BUILTIN_COMMANDS.has(cmd) ||
			(cmd === "plugin" && pluginIdSchema.safeParse(operands[0]).success)
		)
	)
		throw new CommandError("INVALID_ARGUMENTS", t("cli.batch.unsupported"), 2);
	return { parsed, operands };
}

export function batchCommand(json: boolean) {
	return local("batch", {
		description: t("cli.batch.description"),
		usage: t("cli.batch.usage"),
		session: "required",
		timeout: true,
		async run(_, target) {
			for await (const line of lines()) {
				const ok = await withLocalConfig(() => {
					const { parsed, operands } = parseBatchLine(line, {
						...target,
						json,
					});
					return executeBrowser(parsed, operands, undefined);
				});
				if (!ok) return;
			}
		},
	});
}
