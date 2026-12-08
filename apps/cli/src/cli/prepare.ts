import { resolve } from "node:path";
import {
	commandDescriptions,
	scriptArguments,
	scriptOptions,
} from "@boathook/core";
import { CommandError } from "@boathook/plugin-sdk";
import { Errors, Parser, type z } from "incur";
import { longFlag } from "./options.ts";

const commandSchemas = new Map(
	commandDescriptions.map(({ name, schema }) => [name, schema]),
);

type Schema = z.core.JSONSchema.JSONSchema;
type Field = Schema | boolean | undefined;
type CommandInput = { args?: Schema; flags?: Schema; plugin?: boolean };

function nonNullSchema(field: Field): Schema | undefined {
	if (!field || typeof field !== "object") return;
	const variants = field.anyOf;
	if (variants?.length === 2) {
		const [a, b] = variants;
		if (typeof a === "object" && a.type === "null") return nonNullSchema(b);
		if (typeof b === "object" && b.type === "null") return nonNullSchema(a);
	}
	return field;
}

function pathRule(raw: Field): string | true | undefined {
	const field = nonNullSchema(raw);
	if (!field) return;
	if (field.type === "array" && !Array.isArray(field.items))
		return pathRule(field.items);
	if (field.callerPath === true || typeof field.callerPath === "string")
		return field.callerPath;
}

export function resolveCallerPaths(
	argv: string[],
	input: CommandInput,
	cwd: string,
): string[] {
	const positionals = Object.values(input.args?.properties ?? {});
	const options = Object.entries(input.flags?.properties ?? {});
	if (
		!positionals.some(pathRule) &&
		!options.some(([, field]) => pathRule(field))
	)
		return argv;
	const flags = new Map<string, Field>();
	for (const [name, field] of options) {
		if (input.plugin) {
			flags.set(longFlag(name), field);
			flags.set(`--${name}`, field);
		} else flags.set(name, field);
	}

	const paths: { index: number; offset: number; when: string | true }[] = [];
	function mark(field: Field, index: number, offset = 0) {
		const when = pathRule(field);
		if (when) paths.push({ index, offset, when });
	}

	let position = 0;
	let action: string | undefined;
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === undefined) continue;
		const eq = input.plugin && arg.startsWith("--") ? arg.indexOf("=") : -1;
		const flag = nonNullSchema(flags.get(eq < 0 ? arg : arg.slice(0, eq)));
		if (flag) {
			if (eq >= 0) mark(flag, i, eq + 1);
			else if (flag.type !== "boolean" && flag.count !== true) {
				const next = argv[i + 1];
				if (next !== undefined && (input.plugin || !next.startsWith("--")))
					mark(flag, ++i);
			}
			continue;
		}
		if (
			input.plugin
				? arg.length > 1 && arg.startsWith("-")
				: flags.size > 0 && arg.startsWith("--")
		)
			continue;
		action ??= arg;
		const field = positionals[position];
		mark(field, i);
		if (nonNullSchema(field)?.type !== "array") position++;
	}

	const result = [...argv];
	for (const { index, offset, when } of paths) {
		const token = argv[index];
		if (token && token.length > offset && (when === true || when === action))
			result[index] =
				token.slice(0, offset) + resolve(cwd, token.slice(offset));
	}
	return result;
}

async function readInput(
	input?: string,
	inputJson?: string,
	cwd = process.cwd(),
): Promise<string> {
	if (input !== undefined && inputJson !== undefined) {
		throw new CommandError(
			"INVALID_INPUT",
			"请只选择 --input 或 --input-json。",
		);
	}
	let value = inputJson;
	if (input !== undefined) {
		value =
			input === "-"
				? await Bun.stdin.text()
				: await Bun.file(resolve(cwd, input)).text();
	}
	if (value === undefined) return "";
	try {
		JSON.parse(value);
		return value;
	} catch {
		throw new CommandError("INVALID_INPUT", "请输入有效的 JSON。");
	}
}

export async function prepareCommandArgs(
	command: string,
	argv: string[],
	cwd = process.cwd(),
): Promise<string[]> {
	if (command !== "run") {
		const schema = commandSchemas.get(command);
		return schema
			? resolveCallerPaths(
					argv,
					{ args: schema.args, flags: schema.options },
					cwd,
				)
			: argv;
	}
	const separator = argv.indexOf("--");
	try {
		const parsed = Parser.parse(
			separator < 0 ? argv : argv.slice(0, separator),
			{
				args: scriptArguments,
				options: scriptOptions,
			},
		);
		return [
			resolve(cwd, parsed.args.file),
			await readInput(parsed.options.input, parsed.options.inputJson, cwd),
			...(separator < 0 ? [] : argv.slice(separator + 1)),
		];
	} catch (error) {
		if (error instanceof Errors.BaseError)
			throw new CommandError("INVALID_ARGUMENTS", error.shortMessage);
		throw error;
	}
}
