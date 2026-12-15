import { resolve } from "node:path";
import { CommandError } from "@boathook/plugin-sdk";
import { Errors, Parser, type z } from "incur";
import { inputSchema, selectBuiltinCommand } from "./catalog.ts";
import { scriptArguments, scriptOptions } from "./run.ts";

function longFlag(name: string): string {
	return `--${name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`;
}

type Schema = z.core.JSONSchema.JSONSchema;
type Field = Schema | boolean | undefined;
type CommandInput = { args?: Schema; flags?: Schema; plugin?: boolean };

function schemaFields(root?: Schema) {
	function resolveField(
		field: Field,
		seen = new Set<Schema>(),
	): Schema | undefined {
		if (!field || typeof field !== "object" || seen.has(field)) return;
		seen.add(field);
		if (field.$ref?.startsWith("#/$defs/")) {
			const key = field.$ref
				.slice("#/$defs/".length)
				.replaceAll("~1", "/")
				.replaceAll("~0", "~");
			return { ...resolveField(root?.$defs?.[key], seen), ...field };
		}
		if (field.anyOf?.length === 2) {
			const [a, b] = field.anyOf;
			if (a?.type === "null") return resolveField(b, seen);
			if (b?.type === "null") return resolveField(a, seen);
		}
		if (field.type === "array" && !Array.isArray(field.items))
			return {
				...field,
				callerPath: resolveField(field.items, seen)?.callerPath,
			};
		return field;
	}
	return Object.entries(resolveField(root)?.properties ?? {}).map(
		([name, field]) => [name, resolveField(field)] as const,
	);
}

function pathRule(field?: Schema): string | true | undefined {
	const rule = field?.callerPath;
	if (rule === true || typeof rule === "string") return rule;
}

export function resolveCallerPaths(
	argv: string[],
	input: CommandInput,
	cwd: string,
): string[] {
	const positionals = schemaFields(input.args).map(([, field]) => field);
	const options = schemaFields(input.flags);
	if (
		!positionals.some(pathRule) &&
		!options.some(([, field]) => pathRule(field))
	)
		return argv;
	const flags = new Map<string, Schema | undefined>();
	for (const [name, field] of options) {
		if (input.plugin) {
			flags.set(longFlag(name), field);
			flags.set(`--${name}`, field);
		} else flags.set(name, field);
	}

	const paths: { index: number; offset: number; when: string | true }[] = [];
	function mark(field: Schema | undefined, index: number, offset = 0) {
		const when = pathRule(field);
		if (when) paths.push({ index, offset, when });
	}

	let position = 0;
	let action: string | undefined;
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === undefined) continue;
		const eq = input.plugin && arg.startsWith("--") ? arg.indexOf("=") : -1;
		const flag = flags.get(eq < 0 ? arg : arg.slice(0, eq));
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
		if (field?.type !== "array") position++;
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
	input: string | undefined,
	inputJson: string | undefined,
	cwd: string,
	readStdin: (() => Promise<string>) | undefined,
): Promise<string> {
	if (input !== undefined && inputJson !== undefined) {
		throw new CommandError(
			"INVALID_INPUT",
			"请只选择 --input 或 --input-json。",
		);
	}
	let value = inputJson;
	if (input !== undefined) {
		if (input === "-") {
			if (!readStdin)
				throw new CommandError(
					"INVALID_INPUT",
					"Flow steps require a file path or --input-json.",
				);
			value = await readStdin();
		} else {
			value = await Bun.file(resolve(cwd, input)).text();
		}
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
	cwd: string,
	readStdin?: () => Promise<string>,
): Promise<string[]> {
	if (command !== "run") {
		const resolved = selectBuiltinCommand(command, argv);
		if (!resolved?.definition) return argv;
		const first = resolved.args[0];
		const inputs = resolved.definition.actionInputs;
		const action =
			first && inputs && Object.hasOwn(inputs, first)
				? inputs[first]
				: undefined;
		const schema = inputSchema(action ?? resolved.definition);
		const operands = resolveCallerPaths(
			action ? resolved.args.slice(1) : resolved.args,
			{ args: schema.args, flags: schema.options },
			cwd,
		);
		const prefix = action ? first : resolved.action;
		return prefix ? [prefix, ...operands] : operands;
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
			await readInput(
				parsed.options.input,
				parsed.options.inputJson,
				cwd,
				readStdin,
			),
			...(separator < 0 ? [] : argv.slice(separator + 1)),
		];
	} catch (error) {
		if (error instanceof Errors.BaseError)
			throw new CommandError("INVALID_ARGUMENTS", error.shortMessage);
		throw error;
	}
}
