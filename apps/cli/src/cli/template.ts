import {
	cancelTemplateLogin,
	listTemplates,
	loginToTemplate,
	profileNameSchema,
	removeTemplate,
	renameTemplate,
	saveTemplate,
	templateStatus,
} from "@boathook/core";
import { CommandError } from "@boathook/plugin-sdk";
import { z } from "incur";
import { configJsonOption, readConfigJson } from "./config.ts";
import { local } from "./local.ts";
import { writeError, writeResult } from "./output.ts";

type TemplateEntry = Awaited<ReturnType<typeof listTemplates>>[number];

function templateLine({ name, saved, draft }: TemplateEntry, state?: string) {
	const fields = [
		name,
		saved ? `已保存 ${saved.version} (${saved.state})` : "尚无已保存版本",
	];
	if (saved?.url) fields.push(`默认入口 ${saved.url}`);
	if (draft) {
		fields.push(state ? `待保存草稿 (${state})` : "待保存草稿", draft.resume);
	}
	return fields.join("\t");
}

export function createTemplateProgram(json: boolean) {
	const nameArgs = z.object({ name: profileNameSchema.describe("模板名") });
	async function perform<T>(
		command: string,
		action: () => Promise<T>,
		format?: (data: T) => string,
	) {
		try {
			const data = await action();
			writeResult(`template ${command}`, data, { json, text: format?.(data) });
		} catch (error) {
			writeError(`template ${command}`, error, json);
		}
	}
	return [
		local("template login", {
			description: "打开模板的登录草稿，或继续上一次登录",
			args: nameArgs,
			options: z.object({
				url: z.string().url().optional().describe("本次要登录的网址"),
				configJson: configJsonOption.optional(),
			}),
			run: ({ args, options }) =>
				perform(
					"login",
					async () =>
						loginToTemplate(
							args.name,
							options.url,
							options.configJson === undefined
								? undefined
								: await readConfigJson(options.configJson),
						),
					({ name, state }) =>
						`${name}\t${state}\n查看登录页  boathook --draft ${name} snapshot -i\n核对身份后保存  boathook template save ${name}`,
				),
		}),
		local("template status", {
			description: "查看已保存版本和待保存的登录草稿",
			args: nameArgs,
			run: ({ args }) =>
				perform(
					"status",
					() => templateStatus(args.name),
					(entry) => templateLine(entry, entry.draft?.state),
				),
		}),
		local("template save", {
			description: "保存登录草稿，也可从指定会话或 Chrome profile 副本导入",
			args: nameArgs,
			options: z.object({
				fromSession: profileNameSchema.optional().describe("要保存的会话"),
				from: z
					.string()
					.min(1)
					.optional()
					.describe("包含 Default/ 的 Chrome 用户数据目录副本"),
				url: z.string().url().optional().describe("模板的默认打开页面"),
				configJson: configJsonOption.optional(),
				replace: z.boolean().optional().describe("从指定来源覆盖已有模板"),
			}),
			run: ({ args, options }) =>
				perform(
					"save",
					async () => {
						const { configJson, ...source } = options;
						return saveTemplate(args.name, {
							...source,
							config:
								configJson === undefined
									? undefined
									: await readConfigJson(configJson),
						});
					},
					(result) =>
						[
							`${result.name}\t已保存 ${result.version}`,
							...("warnings" in result ? result.warnings : []),
						].join("\n"),
				),
		}),
		local("template list", {
			description: "列出登录模板和草稿",
			run: () =>
				perform(
					"list",
					listTemplates,
					(entries) =>
						entries.map((entry) => templateLine(entry)).join("\n") ||
						"暂无登录模板或草稿。",
				),
		}),
		local("template rename", {
			description: "重命名已保存的登录模板",
			args: nameArgs.extend({
				newName: profileNameSchema.describe("新模板名"),
			}),
			run: ({ args }) =>
				perform("rename", () => renameTemplate(args.name, args.newName)),
		}),
		local("template remove", {
			description: "删除指定登录模板",
			args: nameArgs,
			options: z.object({ yes: z.boolean().optional() }),
			run: ({ args, options }) =>
				perform("remove", async () => {
					if (!options.yes)
						throw new CommandError(
							"CONFIRM_REQUIRED",
							"请用 template remove NAME --yes 确认删除模板。",
						);
					await removeTemplate(args.name);
					return { name: args.name, removed: true };
				}),
		}),
		local("template cancel", {
			description: "放弃本次登录草稿",
			args: nameArgs,
			run: ({ args }) =>
				perform("cancel", () => cancelTemplateLogin(args.name)),
		}),
	];
}
