import { stat } from "node:fs/promises";
import { pluginError, pluginResponse } from "@boathook/plugin-sdk";
import { z } from "incur";
import type { BrowserContext, Page } from "playwright";
import type { Response } from "../ipc/result.ts";

export const scriptArguments = z.object({
	file: z.string().describe("脚本路径"),
});
export const scriptOptions = z.object({
	inputJson: z.string().optional().describe("直接传入 JSON"),
	input: z.string().optional().describe("JSON 文件路径，- 代表标准输入"),
});

export type ScriptContext = {
	page: Page;
	context: BrowserContext;
	args: string[];
	input: unknown;
};

export async function handleRun(
	page: Page,
	context: BrowserContext,
	[path, input, ...args]: string[],
): Promise<Response> {
	try {
		if (!path) return { ok: false, error: "请指定要运行的 TS 或 JS 文件。" };
		const info = await stat(path);
		// Bun preserves the version suffix in filesystem module specifiers.
		const script = await import(`${path}?boathook=${info.mtimeMs}`);
		if (typeof script.default !== "function") {
			return { ok: false, error: "脚本需要默认导出一个函数。" };
		}
		const data: unknown = await script.default({
			page,
			context,
			args,
			input: input ? JSON.parse(input) : undefined,
		} satisfies ScriptContext);
		return pluginResponse(data);
	} catch (error) {
		return pluginError(error);
	}
}
