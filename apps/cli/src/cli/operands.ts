import {
	type CommandContract,
	type CommandInput,
	flagsOf,
	matchCommandContract,
	type PluginManifest,
	schemaFields,
	suppliedByOption,
	unknownFlagsError,
} from "@boathook/core";
import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import { object } from "@optique/core/constructs";
import { formatMessage, text } from "@optique/core/message";
import { map, multiple, optional } from "@optique/core/modifiers";
import { type Parser, parseSync } from "@optique/core/parser";
import { argument, flag, option } from "@optique/core/primitives";
import type { OptionName } from "@optique/core/usage";
import { string } from "@optique/core/valueparser";

const valueParser = string();
const flagName = (word: string) =>
	word.startsWith("--") ? (word.split("=", 1)[0] as string) : word;
const failure = (reason: string, consumed = 1) => ({
	success: false as const,
	consumed,
	error: [text(reason)],
});
function invalid(reason: string): never {
	throw new CommandError("INVALID_ARGUMENTS", reason, 2);
}

type Flag = ReturnType<typeof flagsOf>[number];
type Value = boolean | string | readonly string[] | undefined;
function terminalOption(
	{ type, implicitValue }: Flag,
	positive: string[],
	negative: string | undefined,
	allowBooleanValue: boolean,
): Parser<"sync", Value, unknown> {
	const names = (negative ? [...positive, negative] : positive) as [
		OptionName,
		...OptionName[],
	];
	const parser = option(...names, valueParser, {
		errors: {
			duplicate: (key) => [
				text(t("commands.call.repeatedOption", { key: flagName(key) })),
			],
		},
	});
	// Normalize bare switches to values on the same parser. Optique owns
	// consumption and cardinality, including repeats across spellings.
	const terminal: Parser<"sync", string, typeof parser.initialState> = {
		...parser,
		parse(context) {
			const [word = "", next] = context.buffer;
			const key = flagName(word);
			if (!positive.includes(key) && key !== negative) return failure("", 0);
			const inline = word !== key;
			let value: string | undefined;
			if (type === "boolean") {
				value = inline ? word.slice(key.length + 1) : String(key !== negative);
				if (
					inline &&
					(!allowBooleanValue ||
						key === negative ||
						!["true", "false"].includes(value))
				)
					return failure(t("commands.call.unexpectedValue", { key }));
			} else if (!inline && (next === undefined || next.startsWith("--"))) {
				if (implicitValue === undefined)
					return failure(t("commands.call.missingValue", { key }));
				value = implicitValue;
			}
			return parser.parse(
				value === undefined || inline
					? context
					: {
							...context,
							buffer: [key, value, ...context.buffer.slice(1)],
						},
			);
		},
	};
	if (type === "array") return optional(multiple(terminal));
	if (type === "boolean")
		return optional(map(terminal, (value) => value === "true"));
	return optional(terminal);
}

// Optique normally treats any flag-like word as an option. Boathook also
// allows negative operands and fields such as CSS custom property names.
function terminalArguments(ownsToken: (word: string) => boolean) {
	const positional = argument(valueParser);
	const operand: Parser<"sync", string, typeof positional.initialState> = {
		...positional,
		parse(context) {
			const [word = ""] = context.buffer;
			// A recognized option belongs to its own parser even when invalid.
			if (ownsToken(word)) return failure("", 0);
			const result = positional.parse({ ...context, optionsTerminated: true });
			if (!result.success) return result;
			return {
				...result,
				next: { ...result.next, optionsTerminated: context.optionsTerminated },
			};
		},
	};
	return multiple(operand);
}

const helpFlag = flag("--help", "-h");
const helpSwitches: Parser<"sync", true, typeof helpFlag.initialState> = {
	...helpFlag,
	parse(context) {
		return helpFlag.leadingNames.has(context.buffer[0] ?? "")
			? helpFlag.parse(context)
			: failure("", 0);
	},
};
const helpPath = object({
	help: multiple(helpSwitches),
	path: terminalArguments((word) => helpSwitches.leadingNames.has(word)),
});
export function readHelpPath(argv: string[]) {
	const parsed = parseSync(helpPath, argv);
	if (!parsed.success) return invalid(formatMessage(parsed.error));
	return parsed.value.path;
}

export function parseOperands(
	contract: CommandContract,
	argv: string[],
	kind: "builtin" | "local" | "plugin" = "builtin",
) {
	const { name, syntax, schema } = contract;
	const flags = Map.groupBy(flagsOf(contract), ({ name }) => name);
	const entries = [...flags.values()].map((group) => {
		const [field, ...aliases] = group as [Flag, ...Flag[]];
		const names = [field.flag, ...aliases.map(({ flag }) => flag)];
		if (kind !== "builtin")
			names.push(
				/* i18n-technical: Machine-readable syntax or value */ `--${field.name}`,
			);
		return { field, positive: [...new Set(names)] };
	});
	const known = new Set(entries.flatMap(({ positive }) => positive));
	const parsers = entries.map(({ field, positive }) => {
		const negation = /* i18n-technical: Machine-readable syntax or value */ `--no-${field.flag.slice(2)}`;
		const negative =
			kind === "local" && field.type === "boolean" && !known.has(negation)
				? negation
				: undefined;
		if (negative) known.add(negative);
		return [
			field.name,
			terminalOption(field, positive, negative, kind === "local"),
		] as const;
	});
	const tail = argv.indexOf("--");
	if (
		tail !== -1 &&
		(kind === "local" || (kind === "builtin" && syntax !== "delimited"))
	)
		return invalid(t("commands.call.unexpectedSeparator"));

	const parser = object({
		options: object(Object.fromEntries(parsers)),
		operands: terminalArguments((word) => known.has(flagName(word))),
	});
	const parsed = parseSync(parser, tail < 0 ? argv : argv.slice(0, tail));
	if (!parsed.success) return invalid(formatMessage(parsed.error));
	const options: CommandInput = Object.create(null);
	for (const {
		field: { name, type },
	} of entries) {
		const raw = parsed.value.options[name];
		if (raw === undefined) continue;
		if (typeof raw === "string" || typeof raw === "boolean") {
			options[name] =
				kind === "local" && (type === "number" || type === "integer")
					? Number(raw)
					: raw;
		} else if (raw.length) options[name] = [...raw];
	}
	const args: CommandInput = Object.create(null);
	const fields = schemaFields(schema.args);
	const trailing = fields.find(([, field]) => field?.afterSeparator);
	const positionals = fields.filter((entry) => entry !== trailing);
	const words: string[] = [];
	const unknown: string[] = [];
	for (const word of parsed.value.operands) {
		const field = positionals[words.length]?.[1] ?? positionals.at(-1)?.[1];
		const literal =
			field?.literal &&
			(words.length < positionals.length || field.type === "array");
		if (/^--?[^0-9.]/.test(word) && !literal) unknown.push(flagName(word));
		else words.push(word);
	}
	if (unknown.length) return invalid(unknownFlagsError(name, unknown));
	if (tail !== -1) {
		const rest = argv.slice(tail + 1);
		if (trailing) args[trailing[0]] = rest;
		else words.push(...rest);
	}
	for (const [key, field] of positionals) {
		if (!words.length) break;
		if (suppliedByOption(field, options)) continue;
		args[key] =
			field?.type === "array" ? words.splice(0) : (words.shift() as string);
	}
	if (words.length)
		return invalid(
			t("commands.call.unexpectedPositionalArgumentsRunHelp") +
				name +
				t("commands.call.usage"),
		);
	return { args, options };
}

export function readOperands(
	contract: CommandContract,
	argv: string[],
	kind?: "builtin" | "plugin",
) {
	const { args, options } = parseOperands(contract, argv, kind);
	return { command: contract.name, input: { ...options, ...args } };
}

export function commandCall(words: string[], plugin?: PluginManifest) {
	const { command, argv } = matchCommandContract(words, plugin);
	return readOperands(command, argv, plugin ? "plugin" : "builtin");
}
