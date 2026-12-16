import {
	CommandError,
	indexCommands,
	matchCommand,
} from "@boathook/plugin-sdk";
import type { WireRequest } from "../ipc/protocol.ts";

import type { PluginManifest } from "../plugins/manifest.ts";
import { commandDescriptions, commandLeaves } from "./catalog.ts";
import type { OperandSyntax } from "./definitions/definition.ts";
import { evalArguments } from "./eval.ts";
import { unknownFlagsError } from "./flags.ts";

type FlowCommand = Pick<WireRequest, "command" | "input">;
type Fields = {
	properties?: Record<
		string,
		| boolean
		| {
				type?: unknown;
				inputName?: string;
				implicitValue?: string;
				literal?: boolean;
		  }
	>;
	required?: string[];
};
type Contract = {
	syntax?: OperandSyntax;
	name: string;
	schema: { args?: Fields; options?: Fields };
};
type Input = NonNullable<FlowCommand["input"]>;
const actions = indexCommands<Contract>(commandLeaves(commandDescriptions));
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
function flagsOf({ schema }: Contract) {
	return Object.entries(schema.options?.properties ?? {}).map(([key, type]) => {
		const flag = key.startsWith("-")
			? key
			: `--${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
		const name =
			(typeof type === "object" ? type.inputName : undefined) ??
			key.replace(/^-+/, "").replace(/-([a-z])/g, (_, c) => c.toUpperCase());
		if (Object.hasOwn(schema.args?.properties ?? {}, name))
			throw new Error(`Argument and option conflict: ${name}`);
		return {
			flag,
			name,
			type: typeof type === "object" ? type.type : undefined,
			implicitValue: typeof type === "object" ? type.implicitValue : undefined,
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
			group ? `Usage: ${group.usage}` : `Unknown command: ${words.join(" ")}`,
		);
	}
	const { command, argv } = hit;
	const input: Input = Object.create(null);
	const flags = flagsOf(command);
	const positionals = Object.entries(command.schema.args?.properties ?? {});
	const unknown: string[] = [];
	const args: string[] = [];
	for (let i = 0; i < argv.length; i++) {
		const word = argv[i] as string;
		if (word === "--") {
			if (
				!plugin &&
				command.syntax !== "script" &&
				command.syntax !== "locator" &&
				command.syntax !== "delimited"
			)
				return invalid("Unexpected -- separator.");
			if (command.syntax === "script") input.args = argv.slice(i + 1);
			else args.push(...argv.slice(i + 1));
			break;
		}
		const eq = word.startsWith("--") ? word.indexOf("=") : -1;
		const key = eq < 0 ? word : word.slice(0, eq);
		const spec = flags.find(
			(f) => f.flag === key || (plugin && `--${f.name}` === key),
		);
		if (!spec) {
			const field = positionals[args.length]?.[1];
			if (
				/^--?[^0-9.]/.test(word) &&
				command.syntax !== "expression" &&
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
			return invalid(`Repeated option: ${key}`);
		if (type === "boolean") {
			if (eq >= 0) return invalid(`Unexpected value for ${key}`);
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
			return invalid(`Missing value for ${key}`);
		if (type === "array") {
			input[name] ??= [];
			const values = input[name];
			if (Array.isArray(values)) values.push(value);
		} else input[name] = value;
	}
	if (unknown.length) return invalid(unknownFlagsError(command.name, unknown));
	for (const [key, field] of positionals) {
		if (!args.length) break;
		if (
			command.syntax === "locator" &&
			key === "selector" &&
			input.name !== undefined
		)
			continue;
		input[key] =
			typeof field === "object" && field.type === "array"
				? args.splice(0)
				: (args.shift() as string);
	}
	if (args.length)
		return invalid(
			"Unexpected positional arguments. Run boathook help " +
				command.name +
				" for usage.",
		);
	return { command: command.name, input };
}
// Existing browser handlers consume ordered operands. Keep that representation
// inside this adapter, never in a saved flow or a socket message.
export function commandOperands(
	{ command, input = {} }: FlowCommand,
	plugin?: PluginManifest,
) {
	if (command === "status" && !Object.keys(input).length)
		return { cmd: "status", args: [] };
	const contract = (plugin ? pluginActions(plugin) : actions).get(command);
	if (!contract)
		throw new CommandError(
			"COMMAND_NOT_FOUND",
			`Unknown command: ${command}`,
			2,
		);
	if (contract.syntax === "locator") {
		if (
			[input.name, input.selector, input.ref].filter(
				(value) => value !== undefined,
			).length !== 1
		)
			return invalid("Provide exactly one target or --name.");
		if (input.ref !== undefined) {
			const { ref, ...params } = input;
			input = { ...params, selector: ref };
		}
	}
	const remaining = new Set(Object.keys(input));
	const options: string[] = [];
	const args: string[] = [];
	for (const { name, flag, type } of flagsOf(contract)) {
		if (!remaining.delete(name)) continue;
		const value = input[name];
		if (type === "boolean") {
			if (typeof value !== "boolean")
				return invalid(`Expected a boolean for ${name}`);
			if (value) options.push(flag);
			continue;
		}
		if (Array.isArray(value) && type !== "array")
			return invalid(`Unexpected array for ${name}`);
		for (const item of Array.isArray(value) ? value : [value]) {
			if (
				typeof item === "boolean" ||
				item === undefined ||
				String(item).startsWith("--")
			)
				return invalid(`Invalid value for ${flag}`);
			options.push(flag, String(item));
		}
	}
	let missing = false;
	for (const [key, field] of Object.entries(
		contract.schema.args?.properties ?? {},
	)) {
		if (
			contract.syntax === "locator" &&
			key === "selector" &&
			input.name !== undefined
		)
			continue;
		if (!remaining.delete(key)) {
			missing = true;
			continue;
		}
		if (missing) return invalid(`Missing preceding argument for ${key}`);
		const value = input[key];
		if (
			Array.isArray(value) &&
			(typeof field !== "object" || field.type !== "array")
		)
			return invalid(`Unexpected array for ${key}`);
		for (const item of Array.isArray(value) ? value : [value]) {
			if (typeof item === "boolean" || item === undefined)
				return invalid(`Invalid argument: ${key}`);
			if (
				String(item).startsWith("--") &&
				contract.syntax !== "expression" &&
				contract.syntax !== "locator" &&
				contract.syntax !== "delimited"
			)
				return invalid(`Invalid argument: ${key}`);
			args.push(String(item));
		}
	}
	if (contract.syntax === "script" && remaining.delete("args")) {
		if (!Array.isArray(input.args)) return invalid("Expected script arguments");
		options.push("--", ...input.args);
	}
	if (remaining.size)
		return invalid(
			`Unknown input for ${command}: ${[...remaining].join(", ")}`,
		);
	const [cmd, ...prefix] = command.split(" ");
	if (contract.syntax === "locator") {
		if (input.near !== undefined && input.index !== undefined)
			return invalid("Choose --near or --index.");
		for (const field of contract.schema.args?.required ?? []) {
			const value = input[field];
			if (value === undefined || (Array.isArray(value) && value.length === 0))
				return invalid(`Missing ${field}.`);
		}
	}
	if (command === "eval")
		return {
			cmd: "eval",
			args: evalArguments(args, input.stdin === true),
		};
	// Preserve every positional literally, including empty strings and flag-like text.
	if (contract.syntax === "locator" || contract.syntax === "delimited")
		return { cmd: cmd as string, args: [...prefix, ...options, "--", ...args] };
	if (contract.syntax === "expression" && !args.length)
		return invalid("Missing expression.");
	const operands = [...args, ...options];
	return plugin
		? { cmd: prefix.join(":"), args: operands }
		: { cmd: cmd as string, args: [...prefix, ...operands] };
}
