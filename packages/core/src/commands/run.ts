import { stat } from "node:fs/promises";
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
export const scriptStdin: ReadCliInput = async (input, stdin) => {
	if (input.input !== "-") return;
	if (input.inputJson !== undefined)
		throw new CommandError(
			"INVALID_INPUT",
			t("commands.run.pleaseSpecifyEitherInputOrInput"),
			2,
		);
	delete input.input;
	input.inputJson = await stdin.text();
};
export const scriptArguments = z.object({
	file: callerPath()
		.min(1)
		.meta({ callerPath: true, description: t("commands.run.scriptPath") }),
	args: z.array(z.string()).optional().meta({ afterSeparator: true }),
});
export const scriptOptions = z.object({
	inputJson: z.string().optional().describe(t("commands.run.passJsonDirectly")),
	input: z
		.string()
		.min(1)
		.optional()
		.describe(t("commands.run.pathJsonFileRepresentsStandardInput")),
});

export function scriptInput({
	input,
	inputJson,
}: z.infer<typeof scriptOptions>) {
	if (input === "-")
		throw new Error(t("commands.run.flowStepsRequireFilePathOr"));
	if (input !== undefined && inputJson !== undefined)
		throw new Error(t("commands.run.chooseInputOrInputJson"));
	if (input !== undefined)
		return async (cwd: string) => Bun.file(resolve(cwd, input)).json();
	const data: unknown =
		inputJson === undefined ? undefined : JSON.parse(inputJson);
	return () => data;
}

export type ScriptContext = {
	page: Page;
	context: BrowserContext;
	args: string[];
	input: unknown;
	signal?: AbortSignal;
};

export async function handleRun(
	page: Page,
	context: BrowserContext,
	{ file: path, args = [] }: z.output<typeof scriptArguments>,
	input: unknown,
	signal?: AbortSignal,
): Promise<Response> {
	try {
		if (!path)
			return { ok: false, error: t("commands.run.pleaseSpecifyTsOrJsFile") };
		const info = await stat(path);
		signal?.throwIfAborted();
		// Bun preserves the version suffix in filesystem module specifiers.
		const script = await import(`${path}?boathook=${info.mtimeMs}`);
		if (typeof script.default !== "function") {
			return {
				ok: false,
				error: t("commands.run.scriptMustDefaultExportFunction"),
			};
		}
		signal?.throwIfAborted();
		const data: unknown = await script.default({
			page,
			context,
			args,
			input,
			signal,
		} satisfies ScriptContext);
		return pluginResponse(data);
	} catch (error) {
		return pluginError(error);
	}
}
