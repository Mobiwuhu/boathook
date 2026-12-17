import {
	inspectSessionConfig,
	parseConfigJson,
	validateStartupConfig,
} from "@boathook/core";
import { t } from "@boathook/i18n";
import { z } from "incur";
import { local } from "./local.ts";
import { writeError, writeResult } from "./output.ts";

export const configJsonOption = z
	.string()
	.describe(t("cli.config.sessionConfigurationJsonRepresentsStandardInput"));

export async function readConfigJson(value: string) {
	const text = value === "-" ? await Bun.stdin.text() : value;
	return parseConfigJson(text);
}

export function createConfigProgram(json: boolean) {
	return [
		local("config validate", {
			description: t("cli.config.validatingStartJsonAndPluginOptions"),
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
