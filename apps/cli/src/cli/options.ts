import {
	inputHoldId,
	MAX_TIMEOUT_MS,
	parseProfileName,
	profileNameSchema,
	videoLabel,
} from "@boathook/core/client";
import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import { bash, fish, zsh } from "@optique/core/completion";
import { object, or } from "@optique/core/constructs";
import { text } from "@optique/core/message";
import { map, multiple, optional } from "@optique/core/modifiers";
import { flag, option } from "@optique/core/primitives";
import { zod } from "@optique/zod";
import { z } from "zod";

export const completionShell = z.enum(["bash", "zsh", "fish"]);
export const shells = { bash, zsh, fish };
export const completionFlag = "--boathook-complete";

const nonEmpty = zod(z.string().min(1), { placeholder: "" });
const profile = zod(profileNameSchema, { placeholder: "" });
export const jsonFlag = "--json";
const globals = {
	observe: optional(
		flag("--observe", {
			description: [
				text(t("cli.options.afterActionCompletionReadSnapshotRequest")),
			],
		}),
	),
	inputHold: optional(
		option(
			"--input-hold",
			"--inputHold",
			zod(inputHoldId, { placeholder: "" }),
			{ description: [text(t("cli.options.inputPressIdCurrentTab"))] },
		),
	),
	tab: optional(
		option("--tab", nonEmpty, {
			description: [text(t("cli.options.targetTabNameOrId"))],
		}),
	),
	step: optional(
		option("--step", zod(videoLabel, { placeholder: "" }), {
			description: [text(t("cli.options.stepLabelForActiveVideo"))],
		}),
	),
	snapshotId: optional(
		option("--snapshot-id", "--snapshotId", nonEmpty, {
			description: [text(t("cli.options.snapshotIdElementNumber"))],
		}),
	),
	session: optional(
		option("--session", profile, {
			description: [text(t("cli.options.targetSessionName"))],
		}),
	),
	draft: optional(
		option("--draft", profile, {
			description: [text(t("cli.options.templateLoginDraftOperate"))],
		}),
	),
	timeout: optional(
		option(
			"--timeout",
			zod(z.coerce.number().int().positive().max(MAX_TIMEOUT_MS), {
				placeholder: 1,
			}),
			{ description: [text(t("cli.options.commandTimeoutInMilliseconds"))] },
		),
	),
	// Output preferences use the last spelling. Target selectors are single-use.
	json: map(
		multiple(
			or(
				flag(jsonFlag, "--json=true", {
					description: [text(t("cli.options.outputJsonResponse"))],
				}),
				map(flag("--no-json", "--json=false"), () => false),
			),
		),
		(values) => values.at(-1),
	),
};
export const globalOptions = object(globals);

export function longFlag(name: string): string {
	return `--${name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`;
}

export const globalFlags = Object.keys(globals).map(longFlag);

export function selectSession(explicit?: string): string {
	const name = explicit ?? process.env.BOATHOOK_SESSION;
	if (!name)
		throw new CommandError("SESSION_REQUIRED", t("cli.sessionRequired"));
	return parseProfileName(name);
}

export async function requireTemplateLoginSession(name: string) {
	const core = require("@boathook/core") as typeof import("@boathook/core");
	return core.requireTemplateLoginSession(name);
}
