import {
	inspectSessionConfig,
	parseConfigJson,
	validateStartupConfig,
} from "@boathook/core";
import { Cli, z } from "incur";
import { selectSession } from "./options.ts";
import { writeError, writeResult } from "./output.ts";
import type { CommandTarget } from "./parse.ts";

export const configJsonOption = z
	.string()
	.describe("会话配置 JSON，- 代表标准输入");

export async function readConfigJson(value: string) {
	const text = value === "-" ? await Bun.stdin.text() : value;
	return parseConfigJson(text);
}

export function createConfigProgram(json: boolean, target: CommandTarget) {
	return Cli.create("config", {
		description: "校验 JSON 或查看会话保存的配置",
	})
		.command("validate", {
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
		})
		.command("inspect", {
			description: "查看会话配置的位置、生效版本与插件",
			options: z.object({
				plugin: z.string().min(1).optional().describe("查看指定插件保存的选项"),
			}),
			async run(c) {
				let session: string | undefined;
				try {
					session = selectSession(undefined, target.session);
					writeResult(
						"config inspect",
						await inspectSessionConfig(
							session,
							c.options.plugin,
							target.timeout,
						),
						{ json, session },
					);
				} catch (error) {
					writeError("config inspect", error, json, session);
				}
			},
		});
}
