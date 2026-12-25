import { type ParseArgsConfig, parseArgs } from "node:util";
import type { z } from "zod";
import { t } from "#i18n";
import { CommandError } from "./errors.ts";

type Schema = z.ZodObject | undefined;
type Values<S extends Schema> = S extends z.ZodObject
	? z.output<S>
	: Record<never, never>;
export type ParsedInput<A extends Schema, F extends Schema> = {
	args: Values<A>;
	options: Values<F>;
};

// A transform changes the output, but argv follows its input schema.
function inputType(field: unknown): string | undefined {
	const def = (field as z.ZodType | undefined)?.def;
	if (!def) return;
	if ("innerType" in def) return inputType(def.innerType);
	if (def.type === "pipe" && "in" in def) return inputType(def.in);
	return def.type;
}

// API 6 transports scalar values as strings. Restore numeric fields before
// applying Zod, without turning an empty token into zero.
function scalarValue(type: string | undefined, value: string) {
	if (type !== "number") return value;
	return value.trim() ? Number(value) : Number.NaN;
}

// API 6 plugins receive argv. Keep tokenization here so
// plugin bundles need no CLI framework. Run each schema on the whole object once.
export function parseCommandInput<A extends Schema, F extends Schema>(
	argv: string[],
	args: A | undefined,
	options: F | undefined,
	alias?: Record<string, string>,
): ParsedInput<A, F> {
	const names = new Map<
		string,
		{ key: string; type: string | undefined; negative?: boolean }
	>();
	const specs: NonNullable<ParseArgsConfig["options"]> = {};
	for (const [key, field] of Object.entries(options?.shape ?? {})) {
		const type = inputType(field);
		const spec = {
			type: type === "boolean" ? ("boolean" as const) : ("string" as const),
			multiple: type === "array",
			...(alias?.[key] ? { short: alias[key] } : {}),
		};
		const flag = key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
		for (const name of new Set([key, flag])) {
			names.set(name, { key, type });
			specs[name] = spec;
		}
		// A generated negation must never replace a declared option.
		if (type === "boolean" && !names.has(`no-${flag}`)) {
			names.set(`no-${flag}`, { key, type, negative: true });
			specs[`no-${flag}`] = { type: "boolean" };
		}
	}
	const { tokens, positionals } = parseArgs({
		args: argv,
		options: specs,
		strict: false,
		allowPositionals: true,
		tokens: true,
	});
	const fields = Object.entries(args?.shape ?? {});
	const positional: Record<string, unknown> = Object.create(null);
	const flags: Record<string, unknown> = Object.create(null);
	if (
		positionals.length > fields.length &&
		inputType(fields.at(-1)?.[1]) !== "array"
	)
		throw new CommandError(
			"INVALID_ARGUMENTS",
			t("sdk.input.unexpectedPositionalArguments"),
			2,
		);
	for (const [index, [name, field]] of fields.entries()) {
		const value = positionals[index];
		if (value === undefined) break;
		const type = inputType(field);
		if (type === "array") {
			if (index !== fields.length - 1)
				throw new CommandError(
					"INVALID_ARGUMENTS",
					t("sdk.input.unexpectedPositionalArguments"),
				);
			positional[name] = positionals.slice(index);
		} else positional[name] = scalarValue(type, value);
	}
	for (const token of tokens) {
		if (token.kind !== "option") continue;
		const option = names.get(token.name);
		if (!option)
			throw new CommandError(
				"INVALID_ARGUMENTS",
				t("sdk.input.unexpectedOption", { rawName: token.rawName }),
				2,
			);
		const { key, type, negative } = option;
		if (Object.hasOwn(flags, key) && type !== "array")
			throw new CommandError(
				"INVALID_ARGUMENTS",
				t("sdk.input.repeatedOption", { rawName: token.rawName }),
				2,
			);
		if (type === "boolean") {
			if (
				token.value !== undefined &&
				(negative || (token.value !== "true" && token.value !== "false"))
			)
				throw new CommandError(
					"INVALID_ARGUMENTS",
					t("sdk.input.unexpectedOption", { rawName: token.rawName }),
				);
			flags[key] = !negative && token.value !== "false";
			continue;
		}
		const value = token.value;
		if (value === undefined || (!token.inlineValue && value.startsWith("--")))
			throw new CommandError(
				"INVALID_ARGUMENTS",
				t("sdk.input.missingValue", { rawName: token.rawName }),
			);
		if (type === "array") {
			flags[key] ??= [];
			const values = flags[key];
			if (Array.isArray(values)) values.push(value);
		} else flags[key] = scalarValue(type, value);
	}
	return {
		args: args?.parse(positional) ?? {},
		options: options?.parse(flags) ?? {},
	} as ParsedInput<A, F>;
}

// A path can be a group or an executable command, never both.
export function indexCommands<T extends { name: string }>(items: Iterable<T>) {
	const leaves = new Map<string, T>();
	const groups = new Map<string, string>();
	for (const item of items) {
		const words = item.name.split(" ");
		for (let i = 1; i <= words.length; i++) {
			const key = words.slice(0, i).join(" ");
			const other =
				leaves.get(key)?.name ??
				(i === words.length ? groups.get(key) : undefined);
			if (other)
				throw new Error(
					t("sdk.input.conflictingCommandsAnd", { other, name: item.name }),
				);
			if (i < words.length) groups.set(key, item.name);
		}
		leaves.set(item.name, item);
	}
	return leaves;
}
export function matchCommand<T>(
	index: ReadonlyMap<string, T>,
	words: string[],
) {
	for (let i = 1; i <= words.length; i++) {
		const name = words.slice(0, i).join(" ");
		const command = index.get(name);
		if (command) return { command, argv: words.slice(i) };
	}
}
