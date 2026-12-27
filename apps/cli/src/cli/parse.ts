import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import { seq } from "@optique/core/constructs";
import { type InferValue, parseSync } from "@optique/core/parser";
import { passThrough } from "@optique/core/primitives";
import { globalOptions } from "./options.ts";

export type CommandTarget = Partial<
	Omit<InferValue<typeof globalOptions>, "json">
>;
export type ParsedArgs = CommandTarget & {
	cmd: string;
	args: string[];
	json: boolean;
};

// Once a command starts, its own parser owns every remaining token.
const invocation = seq(globalOptions, passThrough({ format: "greedy" }));

// Only used on parse failures. A value that looks like --json is still a value.
export function jsonForInvalidGlobalArgs(argv: string[]): boolean {
	let json = false;
	for (let i = 0; i < argv.length; i++) {
		const token = argv[i] as string;
		const name = token.split("=", 1)[0];
		if (!name || !globalOptions.leadingNames.has(name)) break;
		if (name === "--json" || name === "--no-json")
			json = token === "--json" || token === "--json=true";
		else if (name !== "--observe" && token === name) i++;
	}
	return json;
}

function invalidOption(flag: string): never {
	throw new CommandError(
		"INVALID_ARGUMENTS",
		t("cli.parse.invalidOrRepeatedGlobalOption", { flag }),
	);
}
export function parseInvocation(argv: string[]) {
	const result = parseSync(invocation, argv);
	if (!result.success) {
		const term = result.error.find(
			(item) => item.type === "optionName" || item.type === "optionNames",
		);
		if (term?.type === "optionNames") {
			// Value parsers report the localized schema issue. Flag errors may
			// contain raw user input instead, so never echo their value terms.
			const issue = result.error.find((item) => item.type === "value");
			const flag = term.optionNames[0] ?? "";
			if (issue)
				throw new CommandError(
					"INVALID_ARGUMENTS",
					t("cli.parse.invalidGlobalValue", { flag, details: issue.value }),
				);
			return invalidOption(flag);
		}
		return invalidOption(term?.optionName ?? argv[0] ?? "");
	}
	const [options, words] = result.value;
	const first = words[0];
	if (
		first?.startsWith("--no-") &&
		globalOptions.leadingNames.has(first.replace("--no-", "--"))
	)
		return invalidOption(first);
	if (options.session && options.draft)
		throw new CommandError(
			"INVALID_ARGUMENTS",
			t("cli.parse.pleaseSelectEitherSessionNameOr"),
		);
	return { options, words };
}
export type BatchTarget = { json: boolean; session: string; timeout?: number };
export function parseArgs(argv: string[], batch?: BatchTarget): ParsedArgs {
	const { options, words } = parseInvocation(argv);
	const [cmd = "help", ...args] = words;
	if (batch && (options.session || options.draft || options.json !== undefined))
		throw new CommandError("INVALID_ARGUMENTS", t("cli.batch.unsupported"), 2);
	return {
		cmd,
		args,
		...options,
		json: options.json ?? batch?.json ?? false,
		session: options.session ?? batch?.session,
		timeout: options.timeout ?? batch?.timeout,
	};
}

export function parseCommandLine(argv: string[], batch?: BatchTarget) {
	const separator = argv.indexOf("--");
	const parsed = parseArgs(
		separator < 0 ? argv : argv.slice(0, separator),
		batch,
	);
	const { cmd, args } = parsed;
	const help =
		["help", "--help", "-h"].includes(cmd) ||
		args.some((arg) => arg === "--help" || arg === "-h");
	const operands = separator < 0 ? args : [...args, ...argv.slice(separator)];
	return { parsed, help, operands };
}
