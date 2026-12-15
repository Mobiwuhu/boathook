import {
	inputHoldId,
	MAX_TIMEOUT_MS,
	parseProfileName,
	profileNameSchema,
} from "@boathook/core";
import { CommandError } from "@boathook/plugin-sdk";
import { z } from "incur";

export const globalOptions = z.object({
	contentBoundaries: z
		.boolean()
		.optional()
		.describe("标注页面内容的来源和目标标签"),
	maxOutput: z
		.number()
		.int()
		.positive()
		.max(Number.MAX_SAFE_INTEGER)
		.optional()
		.describe("限制回执正文的字符数"),
	observe: z
		.boolean()
		.optional()
		.describe("动作完成后读取快照、请求和页面异常"),
	inputHold: inputHoldId.optional().describe("当前标签页的输入按压 ID"),
	tab: z.string().min(1).optional().describe("目标标签页名称或 ID"),
	snapshotId: z.string().min(1).optional().describe("元素编号所属的快照 ID"),
	session: z.string().min(1).optional().describe("目标会话名称"),
	draft: profileNameSchema.optional().describe("要操作的模板登录草稿"),
	timeout: z
		.number()
		.int()
		.positive()
		.max(MAX_TIMEOUT_MS)
		.optional()
		.describe("命令超时毫秒数"),
	json: z.boolean().optional().describe("输出 JSON 回执"),
});

export function longFlag(name: string): string {
	return `--${name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`;
}

export const globalOptionSpecs = Object.entries(globalOptions.shape).map(
	([name, schema]) => ({
		name,
		flag: longFlag(name),
		takesValue: schema.unwrap().type !== "boolean",
	}),
);
export const globalFlags = globalOptionSpecs.map(({ flag }) => flag);

export function selectSession(explicit?: string): string {
	const name = explicit ?? process.env.BOATHOOK_SESSION;
	if (!name)
		throw new CommandError(
			"SESSION_REQUIRED",
			"请用 --session NAME 选择会话。",
		);
	return parseProfileName(name);
}
