import { resolve } from "node:path";
import { t } from "@boathook/i18n";
import {
	CommandError,
	indexCommands,
	matchCommand,
} from "@boathook/plugin-sdk";
import type { CommandFields, WireRequest } from "../ipc/protocol.ts";
import type { PluginManifest } from "../plugins/manifest.ts";
import { commandTimings } from "../runtime/timeout.ts";
import type { OperandSyntax } from "./definitions/definition.ts";
import { longFlag, type Schema, schemaFields } from "./prepare.ts";
import { defaultTarget, type TargetRule } from "./target.ts";

type CommandCall = Pick<WireRequest, "command" | "input">;

export type CommandContract = {
	target?: TargetRule;
	syntax?: OperandSyntax;
	name: string;
	schema: { args?: Schema; options?: Schema };
};
export type CommandInput = NonNullable<CommandCall["input"]>;
// Only discovery, usage errors and terminal readers need executable definitions.
function catalog(): typeof import("./catalog.ts") {
	return require("./catalog.ts");
}

export function builtinContracts() {
	const { commandLeaves, commandDescriptions, selectBuiltinCommand } =
		catalog();
	return commandLeaves(commandDescriptions).map(
		({ name, syntax, schema, target }) => {
			const [root = "", ...actions] = name.split(" ");
			const definition = selectBuiltinCommand(root, actions)?.definition;
			return {
				name,
				syntax,
				schema,
				target,
				defaultTimeoutMs: definition?.defaultTimeoutMs,
				stdin: definition?.readCliInput && {
					field: definition.readCliInput.field,
					value: definition.readCliInput.value,
				},
			};
		},
	);
}

// Bun embeds this projection of the same catalog when building the executable.
declare const BOATHOOK_COMMANDS: ReturnType<typeof builtinContracts>;
const actions = indexCommands(
	typeof BOATHOOK_COMMANDS === "undefined"
		? builtinContracts()
		: BOATHOOK_COMMANDS,
);
export const BUILTIN_COMMANDS: ReadonlySet<string> = new Set(
	Array.from(actions.keys(), (name) => name.split(" ", 1)[0] as string),
);

export function timingsForCommand(
	{ command, timeout }: { command: string; timeout?: number },
	configMs?: number,
) {
	return commandTimings({
		cliMs: timeout,
		configMs,
		defaultTimeoutMs: actions.get(command)?.defaultTimeoutMs,
	});
}

const invalid = (reason: string): never => {
	throw new CommandError("INVALID_ARGUMENTS", reason, 2);
};
function pluginActions(plugin: PluginManifest) {
	return indexCommands<CommandContract>(
		plugin.commands.map(({ path, args, flags, scope }) => ({
			target: defaultTarget(scope),
			name: ["plugin", plugin.id, ...path].join(" "),
			syntax: "delimited",
			schema: { args, options: flags },
		})),
	);
}
export function suppliedByOption(
	field: Schema | undefined,
	input: CommandInput,
) {
	return (
		typeof field?.alternative === "string" &&
		Object.hasOwn(input, field.alternative)
	);
}
export function flagsOf({ schema }: CommandContract) {
	return schemaFields(schema.options).map(([key, type]) => {
		const flag = key.startsWith("-") ? key : longFlag(key);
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

export function matchCommandContract(words: string[], plugin?: PluginManifest) {
	const hit = matchCommand(plugin ? pluginActions(plugin) : actions, words);
	if (hit) return hit;
	const group = catalog().commandDescriptions.find((c) => c.name === words[0]);
	return invalid(
		group
			? t("commands.call.groupUsage", { usage: group.usage })
			: t("commands.call.unknownCommand", { words: words.join(" ") }),
	);
}

// Only the CLI can consume a terminal stream. IPC always carries data.
export async function readBuiltinCliInput(
	call: CommandCall,
	stdin: Bun.BunFile | undefined,
) {
	const reader = actions.get(call.command)?.stdin;
	if (!reader || !call.input || call.input[reader.field] !== reader.value)
		return;
	if (!stdin) return invalid(t("commands.call.stdinInUse"));
	const [root, ...path] = call.command.split(" ");
	const selected = catalog().selectBuiltinCommand(root as string, path);
	await selected?.definition?.readCliInput?.read(call.input, stdin);
}

// Keep wire values named until their owning schema has parsed them. At this
// boundary we only adapt transport types and caller-relative file names.
export function bindFields(
	contract: CommandContract,
	input: CommandInput = {},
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
	{ command, input }: CommandCall,
	plugin?: PluginManifest,
	cwd?: string,
) {
	const contract = (plugin ? pluginActions(plugin) : actions).get(command);
	const [cmd, ...prefix] = command.split(" ");
	if (!contract) {
		const failure = cmd && catalog().selectBuiltinCommand(cmd, prefix)?.failure;
		if (failure) return invalid(failure.error);
		throw new CommandError(
			"COMMAND_NOT_FOUND",
			t("commands.call.unknownCommand2", { command }),
			2,
		);
	}
	const fields = bindFields(contract, input, cwd);
	if (!plugin) return { cmd: cmd as string, args: prefix, fields };
	// API 6 accepts argv. Use field names and explicit values so cache=false
	// and noCache=true cannot both become the same --no-cache switch.
	const args: string[] = [];
	for (const [name, value] of Object.entries(fields.options)) {
		for (const item of Array.isArray(value) ? value : [value])
			args.push(`--${name}=${item}`);
	}
	const positional = Object.values(fields.args).flat().map(String);
	// A lone dash is already a positional. Only option-like values need --.
	if (positional.some((value) => value.length > 1 && value.startsWith("-")))
		args.push("--");
	args.push(...positional);
	return { cmd: prefix.join(":"), args, fields };
}
