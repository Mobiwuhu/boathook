import { parseProfileName } from "@boathook/core";
import { CommandError } from "@boathook/plugin-sdk";
import { Parser, type z } from "incur";
import { globalOptionSpecs, globalOptions } from "./options.ts";

export type CommandTarget = Pick<
	z.infer<typeof globalOptions>,
	| "session"
	| "draft"
	| "tab"
	| "snapshotId"
	| "inputHold"
	| "timeout"
	| "observe"
	| "contentBoundaries"
	| "maxOutput"
>;
export type ParsedArgs = CommandTarget & {
	cmd: string;
	args: string[];
	json: boolean;
};

export function globalArgsEnd(argv: string[], validate = false): number {
	const seen = new Set<string>();
	let index = 0;
	for (let token = argv[index]; token !== undefined; token = argv[index]) {
		const flag = token.startsWith("--no-")
			? `--${token.slice(5)}`
			: token.split("=", 1)[0];
		const option = globalOptionSpecs.find(
			({ name, flag: long }) => flag === long || flag === `--${name}`,
		);
		if (!option) break;
		if (
			validate &&
			((option.takesValue && token.startsWith("--no-")) ||
				((option.name === "observe" || option.name === "contentBoundaries") &&
					token !== option.flag) ||
				((option.takesValue ||
					option.name === "observe" ||
					option.name === "contentBoundaries") &&
					seen.has(option.name)))
		)
			throw new CommandError(
				"INVALID_ARGUMENTS",
				`Invalid or repeated global option: ${flag}`,
				2,
			);
		seen.add(option.name);
		index += option.takesValue && token === flag ? 2 : 1;
	}
	return index;
}

export function jsonForInvalidGlobalArgs(argv: string[]): boolean {
	const end = globalArgsEnd(argv);
	// Omit a final option with a missing value so earlier output flags still apply.
	const complete = argv.slice(0, end > argv.length ? argv.length - 1 : end);
	const { parsed } = Parser.parseGlobals(complete, globalOptions, undefined, {
		validate: false,
	});
	return String(parsed.json) === "true";
}

export function parseArgs(argv: string[]): ParsedArgs {
	try {
		const end = globalArgsEnd(argv, true);
		const { parsed } = Parser.parseGlobals(argv.slice(0, end), globalOptions);
		const { json, session: selected, ...target } = parsed;
		if (selected && target.draft)
			throw new Error("请选择 --session NAME 或 --draft NAME 中的一个。");
		const [cmd = "help", ...args] = argv.slice(end);
		const options = {
			...target,
			session: selected === undefined ? undefined : parseProfileName(selected),
			json: json === true,
		};
		return { cmd, args, ...options };
	} catch (error) {
		throw new CommandError(
			"INVALID_ARGUMENTS",
			error instanceof Error ? error.message : String(error),
		);
	}
}
