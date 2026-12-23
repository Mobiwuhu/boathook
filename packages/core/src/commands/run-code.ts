import { resolve } from "node:path";
import { t } from "@boathook/i18n";
import {
	CommandError,
	callerPath,
	pluginError,
	pluginResponse,
} from "@boathook/plugin-sdk";
import { z } from "incur";
import type { BrowserContext, Page } from "playwright";
import type { Response } from "../ipc/result.ts";
import type { ReadCliInput } from "./definitions/definition.ts";
import { evaluationResult } from "./eval.ts";
import type { Script } from "./script.ts";

export const scriptStdin: ReadCliInput = async (input, stdin) => {
	if (input.input !== "-") return;
	if (input.inputJson !== undefined)
		throw new CommandError(
			"INVALID_INPUT",
			t("commands.run.chooseInputOrInputJson"),
			2,
		);
	delete input.input;
	input.inputJson = await stdin.text();
};

export const scriptArguments = z.object({
	code: z
		.string()
		.trim()
		.min(1)
		.optional()
		.meta({
			alternative: "filename",
			description: t("commands.run.inlineCode"),
		}),
	args: z.array(z.string()).optional().meta({ afterSeparator: true }),
});
export const scriptOptions = z.object({
	filename: callerPath()
		.min(1)
		.optional()
		.meta({ callerPath: true, description: t("commands.run.scriptPath") }),
	inputJson: z.string().optional().describe(t("commands.run.passJsonDirectly")),
	input: z
		.string()
		.min(1)
		.optional()
		.describe(t("commands.run.pathJsonFileRepresentsStandardInput")),
});

export function prepareScript(
	{ code, args = [] }: z.infer<typeof scriptArguments>,
	{ filename, input, inputJson }: z.infer<typeof scriptOptions>,
): (cwd: string) => Script {
	let source: { code: string } | { filename: string };
	if (code !== undefined && filename === undefined) source = { code };
	else if (filename !== undefined && code === undefined) source = { filename };
	else throw new Error(t("commands.run.chooseSource"));
	if (input === "-") throw new Error(t("commands.run.stdinRequiresCli"));
	if (input !== undefined && inputJson !== undefined)
		throw new Error(t("commands.run.chooseInputOrInputJson"));

	if (input !== undefined)
		return (cwd) => ({ ...source, args, inputFile: resolve(cwd, input) });
	const data: unknown =
		inputJson === undefined ? undefined : JSON.parse(inputJson);
	return () => ({ ...source, args, input: data });
}

type ScriptContext = {
	page: Page;
	context: BrowserContext;
	args: string[];
	input: unknown;
	signal: AbortSignal;
};

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
function compileInline(
	code: string,
): (scope: ScriptContext) => Promise<unknown> {
	const bindings = "{ page, context, input, args, signal }";
	// Only syntax errors select the statement form. Never replay a failed action.
	try {
		return new AsyncFunction(
			bindings,
			`return (
${code}
);`,
		);
	} catch (error) {
		if (!(error instanceof SyntaxError)) throw error;
		return new AsyncFunction(bindings, code);
	}
}

export async function handleRunCode(
	page: Page,
	script: Script,
	signal: AbortSignal,
): Promise<Response> {
	try {
		signal.throwIfAborted();
		const input: unknown =
			"inputFile" in script
				? await Bun.file(script.inputFile).json()
				: script.input;
		const scope = {
			page,
			context: page.context(),
			args: script.args,
			input,
			signal,
		};
		signal.throwIfAborted();
		if ("code" in script) {
			const value = await compileInline(script.code)(scope);
			if (typeof value !== "function") return evaluationResult(value);
			signal.throwIfAborted();
			return evaluationResult(await value(page));
		}
		// Each invocation has a fresh module cache in its own Worker.
		const module = await import(script.filename);
		if (typeof module.default !== "function")
			return {
				ok: false,
				error: t("commands.run.scriptMustDefaultExportFunction"),
			};
		signal.throwIfAborted();
		return pluginResponse(await module.default(scope));
	} catch (error) {
		return pluginError(error);
	}
}
