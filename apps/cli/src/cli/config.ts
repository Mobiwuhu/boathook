import {
	inspectSessionConfig,
	parseConfigJson,
	validateStartupConfig,
} from "@boathook/core";
import { z } from "incur";
import { local } from "./local.ts";
import { writeError, writeResult } from "./output.ts";

export const configJsonOption = z
	.string()
	.describe("会话配置 JSON，- 代表标准输入");

export async function readConfigJson(value: string) {
	const text = value === "-" ? await Bun.stdin.text() : value;
	return parseConfigJson(text);
}

export function createConfigProgram(json: boolean) {
	return [
		local("config validate", {
			description: "校验启动 JSON 和插件选项",
			options: z.object({ configJson: configJsonOption }),
			async run(c) {
				try {
					writeResult(
						"config validate",
						await validateStartupConfig(
							await readConfigJson(c.options.configJson),
						),
						{ json },
					);
				} catch (error) {
					writeError("config validate", error, json);
				}
			},
		}),
		local("config inspect", {
			session: "required",
			timeout: true,
			description: "查看会话配置的位置、生效版本与插件",
			options: z.object({
				plugin: z.string().min(1).optional().describe("查看指定插件保存的选项"),
			}),
			async run(c, { session, timeout }) {
				writeResult(
					"config inspect",
					await inspectSessionConfig(session, c.options.plugin, timeout),
					{ json, session },
				);
			},
		}),
	];
}
