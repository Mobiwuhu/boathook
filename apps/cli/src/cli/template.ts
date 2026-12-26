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
import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import { z } from "zod";
import { configOption, readConfig } from "./config.ts";
import { local } from "./local.ts";
import { writeError, writeResult } from "./output.ts";

type TemplateEntry = Awaited<ReturnType<typeof listTemplates>>[number];

function templateLine({ name, saved, draft }: TemplateEntry, state?: string) {
	const fields = [
		name,
		saved
			? t("cli.template.saved", { version: saved.version, state: saved.state })
			: t("cli.template.noSavedVersionsAvailable"),
	];
	if (saved?.url)
		fields.push(t("cli.template.defaultEntry", { url: saved.url }));
	if (draft) {
		fields.push(
			state
				? t("cli.template.draftSaving", { state })
				: t("cli.template.draftSaving2"),
			draft.resume,
		);
	}
	return fields.join("\t");
}

export function createTemplateProgram(json: boolean) {
	const nameArgs = z.object({
		name: profileNameSchema.describe(t("cli.template.templateName")),
	});
	async function perform<T>(
		command: string,
		action: () => Promise<T>,
		format?: (data: T) => string,
	) {
		try {
			const data = await action();
			writeResult(`template ${command}`, data, {
				json,
				...(!json && { text: format?.(data) }),
			});
		} catch (error) {
			writeError(`template ${command}`, error, json);
		}
	}
	return [
		local("template login", {
			description: t("cli.template.openLoginDraftTemplateOrContinue"),
			args: nameArgs,
			options: z.object({
				url: z
					.string()
					.url()
					.optional()
					.describe(t("cli.template.urlLogInThisTime")),
				config: configOption.optional(),
			}),
			run: ({ args, options }) =>
				perform(
					"login",
					async () =>
						loginToTemplate(
							args.name,
							options.url,
							options.config === undefined
								? undefined
								: await readConfig(options.config),
						),
					({ name, state }) =>
						t("cli.template.viewLoginPageDraftSnapshotVerify", {
							name,
							state,
							name2: name,
							name3: name,
						}),
				),
		}),
		local("template status", {
			description: t("cli.template.viewSavedVersionsAndPendingLogin"),
			args: nameArgs,
			run: ({ args }) =>
				perform(
					"status",
					() => templateStatus(args.name),
					(entry) => templateLine(entry, entry.draft?.state),
				),
		}),
		local("template save", {
			description: t("cli.template.saveLoginDraftOrImportFrom"),
			args: nameArgs,
			options: z.object({
				fromSession: profileNameSchema
					.optional()
					.describe(t("cli.template.sessionBeSaved")),
				from: z
					.string()
					.min(1)
					.optional()
					.describe(t("cli.template.copyChromeUserDataDirectoryDefault")),
				url: z
					.string()
					.url()
					.optional()
					.describe(t("cli.template.defaultOpeningPageTemplate")),
				config: configOption.optional(),
				replace: z
					.boolean()
					.optional()
					.describe(
						t("cli.template.overrideExistingTemplateFromSpecifiedSource"),
					),
			}),
			run: ({ args, options }) =>
				perform(
					"save",
					async () => {
						const { config, ...source } = options;
						return saveTemplate(args.name, {
							...source,
							config:
								config === undefined ? undefined : await readConfig(config),
						});
					},
					(result) =>
						[
							t("cli.template.saved2", {
								name: result.name,
								version: result.version,
							}),
							...("warnings" in result
								? result.warnings.map(({ loginSession }) =>
										t("cli.template.loginCleanupFailed", { loginSession }),
									)
								: []),
						].join("\n"),
				),
		}),
		local("template list", {
			description: t("cli.template.listLoginTemplatesAndDrafts"),
			run: () =>
				perform(
					"list",
					listTemplates,
					(entries) =>
						entries.map((entry) => templateLine(entry)).join("\n") ||
						t("cli.template.noTemplates"),
				),
		}),
		local("template rename", {
			description: t("cli.template.renameAnExistingLoginTemplate"),
			args: nameArgs.extend({
				newName: profileNameSchema.describe(t("cli.template.newTemplateName")),
			}),
			run: ({ args }) =>
				perform("rename", () => renameTemplate(args.name, args.newName)),
		}),
		local("template remove", {
			description: t("cli.template.deleteSpecifiedLoginTemplate"),
			args: nameArgs,
			options: z.object({ yes: z.boolean().optional() }),
			run: ({ args, options }) =>
				perform("remove", async () => {
					if (!options.yes)
						throw new CommandError(
							"CONFIRM_REQUIRED",
							t("cli.template.useTemplateRemoveNameYesConfirm"),
						);
					await removeTemplate(args.name);
					return { name: args.name, removed: true };
				}),
		}),
		local("template cancel", {
			description: t("cli.template.abandonCurrentLoginDraft"),
			args: nameArgs,
			run: ({ args }) =>
				perform("cancel", () => cancelTemplateLogin(args.name)),
		}),
	];
}
