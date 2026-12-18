import {
	inputHoldId,
	MAX_TIMEOUT_MS,
	parseProfileName,
	profileNameSchema,
} from "@boathook/core";
import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import { z } from "incur";

export const completionShell = z.enum(["bash", "zsh", "fish"]);

export const globalOptions = z.object({
	observe: z
		.boolean()
		.optional()
		.describe(t("cli.options.afterActionCompletionReadSnapshotRequest")),
	inputHold: inputHoldId
		.optional()
		.describe(t("cli.options.inputPressIdCurrentTab")),
	tab: z
		.string()
		.min(1)
		.optional()
		.describe(t("cli.options.targetTabNameOrId")),
	snapshotId: z
		.string()
		.min(1)
		.optional()
		.describe(t("cli.options.snapshotIdElementNumber")),
	session: z
		.string()
		.min(1)
		.optional()
		.describe(t("cli.options.targetSessionName")),
	draft: profileNameSchema
		.optional()
		.describe(t("cli.options.templateLoginDraftOperate")),
	timeout: z
		.number()
		.int()
		.positive()
		.max(MAX_TIMEOUT_MS)
		.optional()
		.describe(t("cli.options.commandTimeoutInMilliseconds")),
	json: z.boolean().optional().describe(t("cli.options.outputJsonResponse")),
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
		throw new CommandError("SESSION_REQUIRED", t("cli.sessionRequired"));
	return parseProfileName(name);
}
