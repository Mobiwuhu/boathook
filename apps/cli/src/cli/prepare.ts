import { resolve } from "node:path";
import { scriptArguments, scriptOptions } from "@boathook/core";
import { CommandError } from "@boathook/plugin-sdk";
import { Errors, Parser } from "incur";

type PathArguments = {
	position?: number;
	firstPositional?: number;
	files?: readonly string[];
	values?: readonly string[];
};

const pathArguments: ReadonlyMap<string, PathArguments> = new Map([
	[
		"screenshot",
		{
			firstPositional: 0,
			files: ["--diff"],
			values: ["--selector", "--threshold"],
		},
	],
	["auth-state save", { position: 1 }],
	["auth-state load", { position: 1 }],
	["pdf", { position: 0 }],
	["watch", { position: 0 }],
	["flow-share import", { position: 1 }],
	["trace stop", { files: ["--out"] }],
	["trace view", { firstPositional: 1, values: ["--port"] }],
	["video stop", { files: ["--out"] }],
	["record start", { files: ["--output"], values: ["--name"] }],
	["report", { files: ["--out", "--screenshots"], values: ["--title"] }],
	["responsive", { files: ["--out"], values: ["--breakpoints", "--url"] }],
	["replay", { files: ["--out"] }],
	[
		"crawl",
		{
			files: ["--output"],
			values: [
				"--depth",
				"--extract",
				"--paginate",
				"--max-pages",
				"--rate-limit",
				"--include",
				"--exclude",
			],
		},
	],
	[
		"download wait",
		{
			files: ["--save-to"],
			values: ["--expect-type", "--expect-min-size", "--expect-max-size"],
		},
	],
	["design-audit", { files: ["--tokens"], values: ["--extract"] }],
	[
		"doc-capture",
		{ files: ["--flow", "--output", "--markdown"], values: ["--var"] },
	],
	["monitor", { files: ["--config"], values: ["--last", "--site"] }],
]);

function resolveCommandPaths(
	command: string,
	args: string[],
	cwd: string,
): string[] {
	if (command === "upload")
		return args.map((arg, index) => (index === 0 ? arg : resolve(cwd, arg)));
	const rules =
		pathArguments.get(`${command} ${args[0]}`) ?? pathArguments.get(command);
	if (!rules) return args;
	const result = [...args];
	let foundPath = false;
	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (arg === undefined) continue;
		const isFileFlag = rules.files?.includes(arg);
		if (isFileFlag || rules.values?.includes(arg)) {
			const value = args[index + 1];
			if (value && !value.startsWith("--")) {
				index++;
				if (isFileFlag) result[index] = resolve(cwd, value);
			}
			continue;
		}
		if (
			index === rules.position ||
			(!foundPath &&
				rules.firstPositional !== undefined &&
				index >= rules.firstPositional &&
				!arg.startsWith("--"))
		) {
			if (arg) result[index] = resolve(cwd, arg);
			foundPath = true;
		}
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
	if (command !== "run") return resolveCommandPaths(command, argv, cwd);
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
