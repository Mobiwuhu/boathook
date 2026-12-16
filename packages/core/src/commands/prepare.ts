import { resolve } from "node:path";
import type { z } from "incur";
import { inputSchema, selectBuiltinCommand } from "./catalog.ts";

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

	let literal = false;
	let position = 0;
	let action: string | undefined;
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === undefined) continue;
		if (!literal && arg === "--") {
			literal = true;
			continue;
		}
		const eq = input.plugin && arg.startsWith("--") ? arg.indexOf("=") : -1;
		const flag = !literal && flags.get(eq < 0 ? arg : arg.slice(0, eq));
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
			!literal &&
			(input.plugin
				? arg.length > 1 && arg.startsWith("-")
				: flags.size > 0 && arg.startsWith("--"))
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

export async function prepareCommandArgs(
	command: string,
	argv: string[],
	cwd: string,
): Promise<string[]> {
	const selected = selectBuiltinCommand(command, argv);
	if (!selected?.definition) return argv;
	const { definition, prefix, args } = selected;
	const schema = inputSchema(definition);
	return [
		...prefix,
		...resolveCallerPaths(
			args,
			{ args: schema.args, flags: schema.options },
			cwd,
		),
	];
}
