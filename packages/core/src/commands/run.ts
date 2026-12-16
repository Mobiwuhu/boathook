import { stat } from "node:fs/promises";
import { resolve } from "node:path";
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
			"请只选择 --input 或 --input-json。",
			2,
		);
	delete input.input;
	input.inputJson = await stdin.text();
};
export const scriptArguments = z.object({
	file: callerPath()
		.min(1)
		.meta({ callerPath: true, description: "Script path" }),
	args: z.array(z.string()).optional().meta({ afterSeparator: true }),
});
export const scriptOptions = z.object({
	inputJson: z.string().optional().describe("直接传入 JSON"),
	input: z.string().min(1).optional().describe("JSON 文件路径，- 代表标准输入"),
});

export function scriptInput({
	input,
	inputJson,
}: z.infer<typeof scriptOptions>) {
	if (input === "-")
		throw new Error("Flow steps require a file path or --input-json.");
	if (input !== undefined && inputJson !== undefined)
		throw new Error("Choose --input or --input-json.");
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
		if (!path) return { ok: false, error: "请指定要运行的 TS 或 JS 文件。" };
		const info = await stat(path);
		signal?.throwIfAborted();
		// Bun preserves the version suffix in filesystem module specifiers.
		const script = await import(`${path}?boathook=${info.mtimeMs}`);
		if (typeof script.default !== "function") {
			return { ok: false, error: "脚本需要默认导出一个函数。" };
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
