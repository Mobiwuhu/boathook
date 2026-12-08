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
import { Cli, z } from "incur";
import { configJsonOption, readConfigJson } from "./config.ts";
import { writeError, writeResult } from "./output.ts";

export function createTemplateProgram(json: boolean) {
	const nameArgs = z.object({ name: profileNameSchema.describe("模板名") });
	const replace = z.boolean().optional().describe("保存为已有模板的新版本");
	async function perform(command: string, action: () => Promise<unknown>) {
		try {
			writeResult(`template ${command}`, await action(), { json });
		} catch (error) {
			writeError(`template ${command}`, error, json);
		}
	}
	return Cli.create("template", {
		description: "创建和复用浏览器登录模板",
	})
		.command("login", {
			description: "启动可继续操作的临时登录会话",
			args: nameArgs,
			options: z.object({
				url: z.string().url(),
				replace,
				configJson: configJsonOption.optional(),
			}),
			run: ({ args, options }) =>
				perform("login", async () =>
					loginToTemplate(
						args.name,
						options.url,
						options.replace === true,
						options.configJson === undefined
							? undefined
							: await readConfigJson(options.configJson),
					),
				),
		})
		.command("status", {
			description: "查看模板或临时登录任务",
			args: nameArgs,
			run: ({ args }) => perform("status", () => templateStatus(args.name)),
		})
		.command("save", {
			description: "从会话或 Chrome profile 副本保存模板",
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
				replace,
			}),
			run: ({ args, options }) =>
				perform("save", async () => {
					const { configJson, ...source } = options;
					return saveTemplate(args.name, {
						...source,
						config:
							configJson === undefined
								? undefined
								: await readConfigJson(configJson),
					});
				}),
		})
		.command("ls", {
			description: "列出已保存的登录模板",
			run: () => perform("ls", listTemplates),
		})
		.command("rename", {
			description: "重命名已保存的登录模板",
			args: nameArgs.extend({
				newName: profileNameSchema.describe("新模板名"),
			}),
			run: ({ args }) =>
				perform("rename", () => renameTemplate(args.name, args.newName)),
		})
		.command("rm", {
			description: "删除指定登录模板",
			args: nameArgs,
			options: z.object({ yes: z.boolean().optional() }),
			run: ({ args, options }) =>
				perform("rm", async () => {
					if (!options.yes)
						throw new CommandError(
							"CONFIRM_REQUIRED",
							"请用 template rm NAME --yes 确认删除模板。",
						);
					await removeTemplate(args.name);
					return { name: args.name, removed: true };
				}),
		})
		.command("cancel", {
			description: "停止临时登录会话",
			args: nameArgs,
			run: ({ args }) =>
				perform("cancel", () => cancelTemplateLogin(args.name)),
		});
}
