import {
	describeDevice,
	listDevices,
	listSessions,
	positiveDurationMs,
	profileNameSchema,
	removeSession,
	renameSession,
	reseedSession,
	sessionStatus,
	startSession,
	stopSession,
} from "@boathook/core";
import { CommandError } from "@boathook/plugin-sdk";
import { Completions, z } from "incur";
import { ciOptions, initCI } from "./ci-init.ts";
import {
	configJsonOption,
	createConfigProgram,
	readConfigJson,
} from "./config.ts";
import { doctor } from "./doctor.ts";
import { local } from "./local.ts";
import { completionShell } from "./options.ts";
import { writeCommandResponse, writeError, writeResult } from "./output.ts";
import { createPluginProgram } from "./plugins.ts";
import { createTemplateProgram } from "./template.ts";
import { upgrade, upgradeOptions } from "./upgrade.ts";
import { formatVersion } from "./version.ts";

async function launchOptions(options: {
	url?: string;
	headed?: boolean;
	headless?: boolean;
	idleTimeout?: number;
	template?: string;
	configJson?: string;
	plugin?: string[];
}) {
	if (options.headed && options.headless) {
		throw new CommandError(
			"INVALID_OPTIONS",
			"请只选择 --headed 或 --headless。",
		);
	}
	return {
		url: options.url,
		headed: options.headless ? false : options.headed,
		idleTimeout: options.idleTimeout,
		template: options.template,
		pluginIds: options.plugin,
		config:
			options.configJson === undefined
				? undefined
				: await readConfigJson(options.configJson),
	};
}

export function createProgram(json: boolean) {
	const requiredName = z.object({ name: profileNameSchema.describe("会话名") });

	const sessionOptions = z.object({
		configJson: configJsonOption
			.optional()
			.describe("会话配置 JSON，- 代表标准输入"),
		plugin: z
			.array(z.string().min(1))
			.optional()
			.describe("按 ID 启用已安装的插件，可重复指定"),
		headed: z.boolean().optional().describe("打开 Chrome 窗口"),
		headless: z.boolean().optional().describe("使用无界面 Chrome"),
		idleTimeout: z
			.number()
			.int()
			.min(1)
			.max(2_147_483)
			.optional()
			.describe(
				"设置并保存此会话的闲置停机秒数，覆盖本机 session.stopIfIdleFor，不影响 session.deleteIfIdleFor。",
			),
	});
	const listOptions = z.object({
		running: z.boolean().optional().describe("仅显示运行中的会话"),
		idle: positiveDurationMs
			.optional()
			.describe("仅显示达到空闲时长的会话，例如 7d、24h 或 30m"),
	});
	async function printList({ running, idle }: z.infer<typeof listOptions>) {
		const sessions = await listSessions(Boolean(running), idle);
		const lines = sessions.map(({ name, state, lastUsedAt }) =>
			[name, state, lastUsedAt ?? "-"].join("\t"),
		);
		writeResult("session list", sessions, {
			json,
			text: ["NAME\tSTATE\tLAST USED", ...lines].join("\n"),
		});
	}
	async function report<
		T extends {
			name: string;
			state: string;
			pendingTemplateDraft?: string;
			activeCommand?: { command: string; elapsedMs: number; phase: string };
			restartRequired?: boolean;
			checkpoint?: "saved" | "retained";
		},
	>(
		command: string,
		name: string | undefined,
		action: () => Promise<T>,
		details?: (data: T) => string,
	) {
		try {
			const data = await action();
			let text = `${data.name}\t${data.state}`;
			if (details) text += details(data);
			if (data.activeCommand) {
				const { command, elapsedMs, phase } = data.activeCommand;
				const label =
					phase === "recovering"
						? "正在恢复"
						: phase === "draining"
							? "正在收尾"
							: "正在执行";
				text += `\n${label} ${command}，已运行 ${elapsedMs} 毫秒。`;
			}
			if (data.restartRequired) text += "\n该会话的配置需要重启后恢复。";
			if (data.checkpoint === "retained")
				text += "\n重开时会恢复最后一次成功保存的标签页状态。";
			if (data.pendingTemplateDraft)
				text += `\n已使用模板 ${data.pendingTemplateDraft} 的已保存版本。继续待保存的登录草稿请执行 boathook template login ${data.pendingTemplateDraft}。`;
			writeResult(command, data, {
				json,
				session: data.name,
				text,
			});
		} catch (error) {
			writeError(command, error, json, name);
		}
	}
	function confirmed(yes: boolean | undefined): void {
		if (!yes)
			throw new CommandError(
				"CONFIRM_REQUIRED",
				"请加上 --yes 确认更改此会话的 profile。",
			);
	}
	return [
		local("version", {
			description: "查看版本",
			run() {
				const version = formatVersion();
				writeResult("version", { version }, { json, text: version });
			},
		}),
		local("completions", {
			description: "生成 Shell 补全脚本",
			usage: "boathook completions [bash|zsh|fish]",
			args: z.object({ shell: completionShell.default("bash") }),
			run({ args }) {
				// macOS still ships Bash 3.2, which lacks the nosort option.
				const script = `${Completions.register(args.shell, "boathook").replace(" -o nosort", "")}\n`;
				writeResult(
					"completions",
					{ script },
					{ json, text: script.trimEnd() },
				);
			},
		}),
		local("devices list", {
			description: "List all device profiles",
			run: async () =>
				writeCommandResponse("devices list", listDevices("", json), { json }),
		}),
		local("devices search", {
			description: "Search device profiles",
			args: z.object({ query: z.string().trim().min(1) }),
			run: async ({ args }) =>
				writeCommandResponse("devices search", listDevices(args.query, json), {
					json,
				}),
		}),
		local("devices info", {
			description: "Show device details",
			args: z.object({ name: z.string().trim().min(1) }),
			run: async ({ args }) =>
				writeCommandResponse("devices info", describeDevice(args.name, json), {
					json,
				}),
		}),
		local("doctor", {
			description: "检查 Chrome 能否启动并运行页面命令",
			async run() {
				try {
					writeResult("doctor", await doctor(), { json });
				} catch (error) {
					writeError("doctor", error, json);
				}
			},
		}),
		local("upgrade", {
			description: "检查或升级整套 boathook 发行版",
			options: upgradeOptions,
			async run({ options }) {
				try {
					const result = await upgrade(
						options,
						!json && Boolean(process.stdin.isTTY),
					);
					const status = {
						current: "当前版本已是最新",
						available: "有可用更新",
						upgraded: "已升级",
					};
					writeResult("upgrade", result, {
						json,
						text:
							result.state === "current"
								? `${status.current} ${result.fromVersion}`
								: `${status[result.state]} ${result.fromVersion} → ${result.toVersion}`,
					});
				} catch (error) {
					writeError("upgrade", error, json);
				}
			},
		}),
		local("ci init", {
			description: "为当前项目生成 GitHub Actions 浏览器检查工作流",
			options: ciOptions,
			async run({ options }) {
				try {
					const result = await initCI(options);
					writeResult("ci init", result, { json, text: result.text });
				} catch (error) {
					writeError("ci init", error, json);
				}
			},
		}),
		...createTemplateProgram(json),
		...createConfigProgram(json),
		...createPluginProgram(json),
		local("session start", {
			description: "启动或恢复浏览器会话",
			args: requiredName,
			options: sessionOptions.extend({
				url: z.string().url().optional().describe("首次打开的网页"),
				template: profileNameSchema
					.optional()
					.describe("用于首次派生的登录模板"),
			}),
			run: (c) =>
				report("session start", c.args.name, async () =>
					startSession(c.args.name, await launchOptions(c.options)),
				),
		}),
		local("session status", {
			description: "查看浏览器会话状态",
			args: requiredName,
			run: (c) =>
				report(
					"session status",
					c.args.name,
					() => sessionStatus(c.args.name),
					(data) => `\nLAST USED\t${data.lastUsedAt ?? "-"}`,
				),
		}),
		local("session stop", {
			description: "关闭浏览器会话并保留可恢复的状态",
			args: requiredName,
			run: (c) =>
				report("session stop", c.args.name, () => stopSession(c.args.name)),
		}),
		local("session restart", {
			description: "用原 profile 重开会话",
			args: requiredName,
			options: sessionOptions,
			run: (c) =>
				report("session restart", c.args.name, async () =>
					startSession(c.args.name, await launchOptions(c.options), true),
				),
		}),
		local("session list", {
			description: "列出具名浏览器会话",
			options: listOptions,
			run: (c) => printList(c.options),
		}),
		local("session rename", {
			description: "重命名已停止的会话",
			args: requiredName.extend({
				newName: profileNameSchema.describe("新会话名"),
			}),
			run: (c) =>
				report("session rename", c.args.name, () =>
					renameSession(c.args.name, c.args.newName),
				),
		}),
		local("session reseed", {
			description: "从模板重新派生已停止会话的 profile",
			args: requiredName,
			options: z.object({
				yes: z.boolean().optional(),
				template: profileNameSchema,
			}),
			run: (c) =>
				report("session reseed", c.args.name, async () => {
					confirmed(c.options.yes);
					return reseedSession(c.args.name, c.options.template);
				}),
		}),
		local("session remove", {
			description: "删除已停止的会话和它的 profile",
			args: requiredName,
			options: z.object({ yes: z.boolean().optional() }),
			run: (c) =>
				report("session remove", c.args.name, async () => {
					confirmed(c.options.yes);
					const name = c.args.name;
					await removeSession(name);
					return { name, state: "removed" };
				}),
		}),
	];
}
