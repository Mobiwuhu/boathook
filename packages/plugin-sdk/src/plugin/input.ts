import { type ParseArgsConfig, parseArgs } from "node:util";
import { Parser, type z } from "incur";
import { t } from "#i18n";
import { CommandError } from "./errors.ts";

type Schema = z.ZodObject | undefined;
function base(field: unknown) {
	let type = field as z.ZodType | undefined;
	while (type && "innerType" in type.def)
		type = type.def.innerType as z.ZodType;
	return type;
}

// Incur drops surplus positionals and keeps the last scalar option. Check the
// token boundaries before parsing so neither case can silently change a call.
export function parseCommandInput<A extends Schema, F extends Schema>(
	argv: string[],
	args: A | undefined,
	options: F | undefined,
	alias?: Record<string, string>,
): Parser.parse.ReturnType<A, F> {
	const names = new Map<string, string>();
	const specs: NonNullable<ParseArgsConfig["options"]> = {};
	for (const [key, field] of Object.entries(options?.shape ?? {})) {
		const type = base(field)?.type;
		const spec = {
			type: type === "boolean" ? ("boolean" as const) : ("string" as const),
			multiple: type === "array",
			...(alias?.[key] ? { short: alias[key] } : {}),
		};
		const flag = key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
		for (const name of new Set([key, flag])) {
			names.set(name, key);
			specs[name] = spec;
		}
		if (type === "boolean") {
			names.set(`no-${flag}`, key);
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
	const fields = Object.values(args?.shape ?? {});
	if (
		positionals.length > fields.length &&
		base(fields.at(-1))?.type !== "array"
	)
		throw new CommandError(
			"INVALID_ARGUMENTS",
			t("sdk.input.unexpectedPositionalArguments"),
			2,
		);
	const seen = new Set<string>();
	for (const token of tokens) {
		if (token.kind !== "option") continue;
		const key = names.get(token.name);
		if (!key)
			throw new CommandError(
				"INVALID_ARGUMENTS",
				t("sdk.input.unexpectedOption", { rawName: token.rawName }),
				2,
			);
		if (seen.has(key) && !specs[key]?.multiple)
			throw new CommandError(
				"INVALID_ARGUMENTS",
				t("sdk.input.repeatedOption", { rawName: token.rawName }),
				2,
			);
		if (
			specs[key]?.type === "string" &&
			(token.value === undefined ||
				(!token.inlineValue && token.value.startsWith("--")))
		)
			throw new CommandError(
				"INVALID_ARGUMENTS",
				t("sdk.input.missingValue", { rawName: token.rawName }),
				2,
			);
		seen.add(key);
	}
	return Parser.parse(argv, {
		args,
		options,
		alias,
	}) as Parser.parse.ReturnType<A, F>;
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
