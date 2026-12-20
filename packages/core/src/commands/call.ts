import { resolve } from "node:path";
import { t } from "@boathook/i18n";
import {
	CommandError,
	indexCommands,
	matchCommand,
} from "@boathook/plugin-sdk";
import type { CommandFields, WireRequest } from "../ipc/protocol.ts";
import type { PluginManifest } from "../plugins/manifest.ts";
import {
	commandDescriptions,
	commandLeaves,
	internalCommands,
	selectBuiltinCommand,
} from "./catalog.ts";
import type { OperandSyntax } from "./definitions/definition.ts";
import { unknownFlagsError } from "./flags.ts";
import { type Schema, schemaFields } from "./prepare.ts";

type FlowCommand = Pick<WireRequest, "command" | "input">;

type Contract = {
	syntax?: OperandSyntax;
	name: string;
	schema: { args?: Schema; options?: Schema };
};
type Input = NonNullable<FlowCommand["input"]>;
const actions = indexCommands<Contract>(commandLeaves(commandDescriptions));
const wireActions = indexCommands<Contract>([
	...actions.values(),
	...internalCommands,
]);
const invalid = (reason: string): never => {
	throw new CommandError("INVALID_ARGUMENTS", reason, 2);
};
function pluginActions(plugin: PluginManifest) {
	return indexCommands<Contract>(
		plugin.commands.map(({ path, args, flags }) => ({
			name: ["plugin", plugin.id, ...path].join(" "),
			schema: { args, options: flags },
		})),
	);
}
function suppliedByOption(field: Schema | undefined, input: Input) {
	return (
		typeof field?.alternative === "string" &&
		Object.hasOwn(input, field.alternative)
	);
}
function flagsOf({ schema }: Contract) {
	return schemaFields(schema.options).map(([key, type]) => {
		const flag = key.startsWith("-")
			? key
			: `--${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
		const name =
			(typeof type?.inputName === "string" ? type.inputName : undefined) ??
			key.replace(/^-+/, "").replace(/-([a-z])/g, (_, c) => c.toUpperCase());
		if (Object.hasOwn(schema.args?.properties ?? {}, name))
			throw new Error(t("commands.call.argumentAndOptionConflict", { name }));
		return {
			flag,
			name,
			type: type?.type,
			implicitValue:
				typeof type?.implicitValue === "string"
					? type.implicitValue
					: undefined,
		};
	});
}
for (const command of actions.values()) flagsOf(command);
// The sender handles terminal spelling and cardinality only. The owner of the
// command applies defaults, refinements and transforms once, after transport.
export function commandCall(
	words: string[],
	plugin?: PluginManifest,
): FlowCommand {
	const hit = matchCommand(plugin ? pluginActions(plugin) : actions, words);
	if (!hit) {
		const group = commandDescriptions.find((c) => c.name === words[0]);
		return invalid(
			group
				? t("commands.call.groupUsage", { usage: group.usage })
				: t("commands.call.unknownCommand", { words: words.join(" ") }),
		);
	}
	return readOperands(hit.command, hit.argv, !!plugin);
}

export function readOperands(
	command: Contract,
	argv: string[],
	plugin = false,
): FlowCommand {
	const input: Input = Object.create(null);
	const flags = flagsOf(command);
	const fields = schemaFields(command.schema.args);
	const trailing = fields.find(
		([, field]) => typeof field === "object" && field.afterSeparator,
	);
	const positionals = fields.filter((field) => field !== trailing);
	const unknown: string[] = [];
	const args: string[] = [];
	for (let i = 0; i < argv.length; i++) {
		const word = argv[i] as string;
		if (word === "--") {
			if (!plugin && command.syntax !== "delimited")
				return invalid(t("commands.call.unexpectedSeparator"));
			if (trailing) input[trailing[0]] = argv.slice(i + 1);
			else args.push(...argv.slice(i + 1));
			break;
		}
		const eq = word.startsWith("--") ? word.indexOf("=") : -1;
		const key = eq < 0 ? word : word.slice(0, eq);
		const spec = flags.find(
			(f) => f.flag === key || (plugin && `--${f.name}` === key),
		);
		if (!spec) {
			const last = positionals.at(-1)?.[1];
			const field =
				positionals[args.length]?.[1] ??
				(typeof last === "object" && last.type === "array" ? last : undefined);
			if (
				/^--?[^0-9.]/.test(word) &&
				!(typeof field === "object" && field.literal)
			) {
				unknown.push(key);
				continue;
			}
			args.push(word);
			continue;
		}
		const { name, type } = spec;
		if (Object.hasOwn(input, name) && type !== "array")
			return invalid(t("commands.call.repeatedOption", { key }));
		if (type === "boolean") {
			if (eq >= 0) return invalid(t("commands.call.unexpectedValue", { key }));
			input[name] = true;
			continue;
		}
		if (
			!plugin &&
			eq < 0 &&
			spec.implicitValue !== undefined &&
			(argv[i + 1] === undefined || argv[i + 1]?.startsWith("--"))
		) {
			input[name] = spec.implicitValue;
			continue;
		}
		const value = eq >= 0 ? word.slice(eq + 1) : argv[++i];
		if (value === undefined || (eq < 0 && value.startsWith("--")))
			return invalid(t("commands.call.missingValue", { key }));
		if (type === "array") {
			input[name] ??= [];
			const values = input[name];
			if (Array.isArray(values)) values.push(value);
		} else input[name] = value;
	}
	if (unknown.length) return invalid(unknownFlagsError(command.name, unknown));
	for (const [key, field] of positionals) {
		if (!args.length) break;
		if (suppliedByOption(field, input)) continue;
		input[key] =
			typeof field === "object" && field.type === "array"
				? args.splice(0)
				: (args.shift() as string);
	}
	if (args.length)
		return invalid(
			t("commands.call.unexpectedPositionalArgumentsRunHelp") +
				command.name +
				t("commands.call.usage"),
		);
	return { command: command.name, input };
}
// Only the CLI can consume a terminal stream. Flow and IPC always carry data.
export async function cliCommandCall(words: string[], stdin: Bun.BunFile) {
	const call = commandCall(words);
	const [root, ...actions] = call.command.split(" ");
	const selected = selectBuiltinCommand(root as string, actions);
	if (call.input) await selected?.definition?.readCliInput?.(call.input, stdin);
	return call;
}
// Keep wire values named until their owning schema has parsed them. At this
// boundary we only adapt transport types and caller-relative file names.
export function bindFields(
	contract: Contract,
	input: Input = {},
	cwd?: string,
): CommandFields {
	const args: Record<string, unknown> = Object.create(null);
	const options: Record<string, unknown> = Object.create(null);
	const remaining = new Set(Object.keys(input));
	const fields = schemaFields(contract.schema.args);
	const optionFields = new Map(schemaFields(contract.schema.options));
	const action = input[fields[0]?.[0] ?? ""];
	function value(name: string, field: (typeof fields)[number][1]) {
		const raw = input[name];
		if (field?.type === "boolean") {
			if (typeof raw !== "boolean")
				return invalid(t("commands.call.expectedBoolean", { name }));
			return raw;
		}
		if (
			raw === undefined ||
			typeof raw === "boolean" ||
			(Array.isArray(raw) && field?.type !== "array")
		)
			return invalid(t("commands.call.invalidValue", { name }));
		const normalize = (item: string | number) => {
			if (field?.type === "number" || field?.type === "integer") {
				if (!String(item).trim())
					return invalid(t("commands.call.expectedNumber", { name }));
				return Number(item);
			}
			const token = String(item);
			return cwd &&
				token &&
				(field?.callerPath === true ||
					(typeof field?.callerPath === "string" &&
						field.callerPath === action))
				? resolve(cwd, token)
				: token;
		};
		if (field?.type === "array")
			return (Array.isArray(raw) ? raw : [raw]).map(normalize);
		return normalize(raw as string | number);
	}
	for (const { name, flag } of flagsOf(contract)) {
		if (!remaining.delete(name)) continue;
		options[name] = value(
			name,
			optionFields.get(flag) ?? optionFields.get(name),
		);
	}
	let missing = false;
	for (const [key, field] of fields) {
		if (suppliedByOption(field, input)) continue;
		if (!remaining.delete(key)) {
			missing = true;
			continue;
		}
		if (missing)
			return invalid(t("commands.call.missingPrecedingArgument", { key }));
		if (
			contract.syntax !== "delimited" &&
			[input[key]].flat().some((item) => String(item).startsWith("--"))
		)
			return invalid(t("commands.call.invalidArgument", { key }));
		args[key] = value(key, field);
	}
	if (remaining.size)
		return invalid(
			t("commands.call.unknownInput", {
				name: contract.name,
				value: [...remaining].join(", "),
			}),
		);
	return { args, options };
}

export function commandOperands(
	{ command, input }: FlowCommand,
	plugin?: PluginManifest,
	cwd?: string,
) {
	const contract = (plugin ? pluginActions(plugin) : wireActions).get(command);
	const [cmd, ...prefix] = command.split(" ");
	if (!contract) {
		const failure = cmd && selectBuiltinCommand(cmd, prefix)?.failure;
		if (failure) return invalid(failure.error);
		throw new CommandError(
			"COMMAND_NOT_FOUND",
			t("commands.call.unknownCommand2", { command }),
			2,
		);
	}
	const fields = bindFields(contract, input, cwd);
	if (!plugin) return { cmd: cmd as string, args: prefix, fields };
	// Plugin API 6 accepts argv. Encode flags at this one external boundary.
	// Inline values keep empty strings and leading hyphens unambiguous.
	const args: string[] = [];
	for (const { name, flag } of flagsOf(contract)) {
		const option = fields.options[name];
		if (option === undefined) continue;
		if (typeof option === "boolean")
			args.push(option ? flag : `--no-${flag.slice(2)}`);
		else
			for (const item of Array.isArray(option) ? option : [option])
				args.push(`${flag}=${item}`);
	}
	const positional = Object.values(fields.args).flat().map(String);
	args.push(...positional);
	return { cmd: prefix.join(":"), args, fields };
}
