import {
	inspectSessionConfig,
	parseConfigJson,
	validateStartupConfig,
} from "@boathook/core";
import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import { z } from "incur";
import { local } from "./local.ts";
import { writeError, writeResult } from "./output.ts";

export const configOption = z
	.string()
	.min(1)
	.describe(t("cli.config.sessionConfigurationFileOrStdin"));

export async function readConfig(source: string) {
	let text: string;
	try {
		text =
			source === "-" ? await Bun.stdin.text() : await Bun.file(source).text();
	} catch {
		throw new CommandError(
			"INVALID_CONFIG",
			t("cli.config.failedToReadSessionConfig", { source }),
		);
	}
	return parseConfigJson(text);
}

export function createConfigProgram(json: boolean) {
	return [
		local("config validate", {
			description: t("cli.config.validatingStartJsonAndPluginOptions"),
			options: z.object({ config: configOption }),
			async run(c) {
				try {
					writeResult(
						"config validate",
						await validateStartupConfig(await readConfig(c.options.config)),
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
			description: t(
				"cli.config.viewSessionConfigurationLocationActiveVersion",
			),
			options: z.object({
				plugin: z
					.string()
					.min(1)
					.optional()
					.describe(t("cli.config.viewOptionsSavedBySpecificPlugin")),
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
