import {
	BUILTIN_COMMANDS,
	describeDevice,
	exportSessionLogs,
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
import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import { z } from "zod";
import { ciOptions, initCI } from "./ci-init.ts";
import { configOption, createConfigProgram, readConfig } from "./config.ts";
import { doctor } from "./doctor.ts";
import { local } from "./local.ts";
import { completionFlag, completionShell, shells } from "./options.ts";
import { writeCommandResponse, writeError, writeResult } from "./output.ts";
import { createPluginProgram } from "./plugins.ts";
import { createTemplateProgram } from "./template.ts";
import { upgrade, upgradeOptions } from "./upgrade.ts";
import { formatVersion } from "./version.ts";

async function launchOptions(options: {
	url?: string;
	headed?: boolean;
	headless?: boolean;
	template?: string;
	config?: string;
	plugin?: string[];
}) {
	if (options.headed && options.headless) {
		throw new CommandError(
			"INVALID_OPTIONS",
			t("cli.program.pleaseSelectOnlyHeadedOrHeadless"),
		);
	}
	return {
		url: options.url,
		headed: options.headless ? false : options.headed,
		template: options.template,
		pluginIds: options.plugin,
		config:
			options.config === undefined
				? undefined
				: await readConfig(options.config),
	};
}

export function createProgram(json: boolean) {
	const requiredName = z.object({
		name: profileNameSchema.describe(t("cli.program.sessionName")),
	});

	const sessionOptions = z.object({
		config: configOption.optional(),
		plugin: z
			.array(z.string().min(1))
			.optional()
			.describe(t("cli.program.enableInstalledPluginsByIdCan")),
		headed: z.boolean().optional().describe(t("cli.program.openChromeWindow")),
		headless: z
			.boolean()
			.optional()
			.describe(t("cli.program.useHeadlessChrome")),
	});
	const listOptions = z.object({
		running: z
			.boolean()
			.optional()
			.describe(t("cli.program.showOnlyRunningSessions")),
		idle: positiveDurationMs
			.optional()
			.describe(t("cli.program.showOnlySessionsThatHaveReached")),
	});
	async function printList({ running, idle }: z.infer<typeof listOptions>) {
		const sessions = await listSessions(Boolean(running), idle);
		const lines = sessions.map(({ name, state, lastUsedAt }) =>
			[name, state, lastUsedAt ?? "-"].join("\t"),
		);
		writeResult("session list", sessions, {
			json,
			text: [t("cli.program.nameStateLastUsed"), ...lines].join("\n"),
		});
	}
	async function report<
		T extends {
			name: string;
			state: string;
			pendingTemplateDraft?: string;
			activeCommand?: { command: string; elapsedMs: number; phase: string };
			queued?: {
				count: number;
				barrier?: { command: string; waitingFor: string[] };
			};
			configurationUpdate?: {
				plugin: string;
				stage: string;
				stalled: boolean;
				elapsedMs: number;
			};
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
			let text = /* i18n-technical: Machine-readable syntax or value */ `${data.name}\t${data.state}`;
			if (details) text += details(data);
			if (data.activeCommand) {
				const { command, elapsedMs, phase } = data.activeCommand;
				const label =
					phase === "draining"
						? t("cli.program.cleaningUp")
						: t("cli.program.executing");
				text += t("cli.program.hasBeenRunningMilliseconds", {
					label,
					command,
					elapsedMs,
				});
			}
			if (data.queued?.count) {
				const { count, barrier } = data.queued;
				text += t("cli.program.queuedCommands", { count });
				if (barrier)
					text += t("cli.program.queuedExclusive", {
						command: barrier.command,
						targets:
							barrier.waitingFor.join(", ") ||
							data.activeCommand?.command ||
							"-",
					});
			}
			if (data.configurationUpdate?.stalled) {
				const { plugin, stage, elapsedMs } = data.configurationUpdate;
				text += t("cli.program.stalledConfiguration", {
					plugin,
					stage,
					elapsedMs,
				});
			}
			if (data.restartRequired)
				text += t("cli.program.sessionConfigurationRequiresRestartTakeEffect");
			if (data.checkpoint === "retained")
				text += t("cli.program.reopeningLastSuccessfullySavedTabState");
			if (data.pendingTemplateDraft)
				text += t("cli.program.usingSavedVersionTemplatePendingLogin", {
					pendingTemplateDraft: data.pendingTemplateDraft,
					pendingTemplateDraft2: data.pendingTemplateDraft,
				});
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
				t("cli.program.addYesConfirmChangingThisSession"),
			);
	}
	return [
		local("version", {
			description: t("cli.program.viewVersion"),
			run() {
				const version = formatVersion();
				writeResult("version", { version }, { json, text: version });
			},
		}),
		local("completions", {
			description: t("cli.program.generateShellCompletionScript"),
			usage: t("cli.program.completionsBashZshFish"),
			args: z.object({ shell: completionShell.default("bash") }),
			run({ args }) {
				const script = shells[args.shell].generateScript("boathook", [
					completionFlag,
					args.shell,
				]);
				writeResult(
					"completions",
					{ script },
					{ json, text: script.trimEnd() },
				);
			},
		}),
		local("devices list", {
			description: t("cli.program.listAllDeviceProfiles"),
			run: async () =>
				writeCommandResponse("devices list", listDevices("", json), { json }),
		}),
		local("devices search", {
			description: t("cli.program.searchDeviceProfiles"),
			args: z.object({ query: z.string().trim().min(1) }),
			run: async ({ args }) =>
				writeCommandResponse("devices search", listDevices(args.query, json), {
					json,
				}),
		}),
		local("devices info", {
			description: t("cli.program.showDeviceDetails"),
			args: z.object({ name: z.string().trim().min(1) }),
			run: async ({ args }) =>
				writeCommandResponse("devices info", describeDevice(args.name, json), {
					json,
				}),
		}),
		local("doctor", {
			description: t("cli.program.checkIfChromeCanStartAnd"),
			async run() {
				try {
					writeResult("doctor", await doctor(), { json });
				} catch (error) {
					writeError("doctor", error, json);
				}
			},
		}),
		local("upgrade", {
			description: t("cli.program.checkOrUpgradeFullDistribution"),
			options: upgradeOptions,
			async run({ options }) {
				try {
					const result = await upgrade(
						options,
						!json && Boolean(process.stdin.isTTY),
					);
					const status = {
						current: t("cli.program.currentVersionAlreadyLatest"),
						available: t("cli.program.anUpdateAvailable"),
						upgraded: t("cli.program.upgraded"),
					};
					writeResult("upgrade", result, {
						json,
						text:
							result.state === "current"
								? /* i18n-technical: Machine-readable syntax or value */ `${status.current} ${result.fromVersion}`
								: /* i18n-technical: Machine-readable syntax or value */ `${status[result.state]} ${result.fromVersion} → ${result.toVersion}`,
					});
				} catch (error) {
					writeError("upgrade", error, json);
				}
			},
		}),
		local("ci init", {
			description: t("cli.program.generateGithubActionsBrowserTestWorkflow"),
			options: ciOptions,
			async run({ options }) {
				try {
					const result = await initCI(options);
					writeResult(
						"ci init",
						{ path: result.path, requiredVariables: ["BOATHOOK_RELEASE_URL"] },
						{ json, text: result.text },
					);
				} catch (error) {
					writeError("ci init", error, json);
				}
			},
		}),
		...createTemplateProgram(json),
		...createConfigProgram(json),
		...createPluginProgram(json),
		local("session start", {
			description: t("cli.program.startOrResumeBrowserSession"),
			args: requiredName,
			options: sessionOptions.extend({
				url: z
					.string()
					.url()
					.optional()
					.describe(t("cli.program.firstPageOpened")),
				template: profileNameSchema
					.optional()
					.describe(t("cli.program.loginTemplateUsedInitialDerivation")),
			}),
			run: (c) =>
				report(
					/* i18n-technical: Machine-readable syntax or value */ "session start",
					c.args.name,
					async () => startSession(c.args.name, await launchOptions(c.options)),
				),
		}),
		local("session status", {
			description: t("cli.program.viewBrowserSessionStatus"),
			args: requiredName,
			run: (c) =>
				report(
					/* i18n-technical: Machine-readable syntax or value */ "session status",
					c.args.name,
					() => sessionStatus(c.args.name),
					(data) =>
						t("cli.program.lastUsed", { lastUsedAt: data.lastUsedAt ?? "-" }),
				),
		}),
		local("session logs", {
			description: t("cli.program.exportSessionLogs"),
			args: requiredName,
			options: z.object({
				out: z.string().min(1).describe(t("cli.program.diagnosticsPath")),
			}),
			async run({ args, options }) {
				const result = await exportSessionLogs(
					args.name,
					options.out,
					BUILTIN_COMMANDS,
				);
				writeResult("session logs", result, { json, text: result.path });
			},
		}),
		local("session stop", {
			description: t("cli.program.closeBrowserSessionAndRetainRecoverable"),
			args: requiredName,
			run: (c) =>
				report(
					/* i18n-technical: Machine-readable syntax or value */ "session stop",
					c.args.name,
					() => stopSession(c.args.name),
				),
		}),
		local("session restart", {
			description: t("cli.program.reopenSessionOriginalProfile"),
			args: requiredName,
			options: sessionOptions,
			run: (c) =>
				report(
					/* i18n-technical: Machine-readable syntax or value */ "session restart",
					c.args.name,
					async () =>
						startSession(c.args.name, await launchOptions(c.options), true),
				),
		}),
		local("session list", {
			description: t("cli.program.listNamedBrowserSessions"),
			options: listOptions,
			run: (c) => printList(c.options),
		}),
		local("session rename", {
			description: t("cli.program.renameStoppedSession"),
			args: requiredName.extend({
				newName: profileNameSchema.describe(t("cli.program.newSessionName")),
			}),
			run: (c) =>
				report(
					/* i18n-technical: Machine-readable syntax or value */ "session rename",
					c.args.name,
					() => renameSession(c.args.name, c.args.newName),
				),
		}),
		local("session reseed", {
			description: t("cli.program.deriveProfileFromTemplateStoppedSession"),
			args: requiredName,
			options: z.object({
				yes: z.boolean().optional(),
				template: profileNameSchema,
			}),
			run: (c) =>
				report(
					/* i18n-technical: Machine-readable syntax or value */ "session reseed",
					c.args.name,
					async () => {
						confirmed(c.options.yes);
						return reseedSession(c.args.name, c.options.template);
					},
				),
		}),
		local("session remove", {
			description: t("cli.program.deleteStoppedSessionAndItsProfile"),
			args: requiredName,
			options: z.object({ yes: z.boolean().optional() }),
			run: (c) =>
				report(
					/* i18n-technical: Machine-readable syntax or value */ "session remove",
					c.args.name,
					async () => {
						confirmed(c.options.yes);
						const name = c.args.name;
						await removeSession(name);
						return { name, state: "removed" };
					},
				),
		}),
	];
}
