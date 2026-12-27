import { open, realpath, rm } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import {
	applyLocalConfig,
	exportLocalConfig,
	inspectSessionConfig,
	parseConfigJson,
	stateRoot,
	validateStartupConfig,
} from "@boathook/core";
import { t } from "@boathook/i18n";
import { CommandError, isCommandError } from "@boathook/plugin-sdk";
import { z } from "zod";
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

async function readGlobalInput(input: string) {
	try {
		const bytes = await (input === "-" ? Bun.stdin : Bun.file(input)).bytes();
		// Preserve a UTF-8 BOM in the source. Never replace malformed bytes.
		return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
			bytes,
		);
	} catch {
		throw new CommandError("INVALID_CONFIG", t("cli.config.readGlobalFailed"));
	}
}

async function exportSettings(out: string) {
	const { source, revision } = await exportLocalConfig();
	const path = resolve(out);
	try {
		// Keep exports out of all managed state, including absent stores,
		// auxiliary files and session directories reached through an alias.
		const directory = await realpath(dirname(path));
		const target = join(directory, basename(path));
		const root = await realpath(stateRoot()).catch(
			(error: NodeJS.ErrnoException) => {
				if (error.code !== "ENOENT") throw error;
				return stateRoot();
			},
		);
		if (
			path === stateRoot() ||
			target === root ||
			target.startsWith(root + sep)
		)
			throw new CommandError(
				"INVALID_ARGUMENTS",
				t("cli.config.outsideState"),
				2,
			);
		const file = await open(target, "wx", 0o600);
		try {
			await file.chmod(0o600);
			await file.writeFile(source);
		} catch (error) {
			await rm(target, { force: true });
			throw error;
		} finally {
			await file.close();
		}
	} catch (error) {
		if (isCommandError(error)) throw error;
		if ((error as NodeJS.ErrnoException).code === "EEXIST")
			throw new CommandError(
				"OUTPUT_EXISTS",
				t("session.diagnostics.outputExists"),
			);
		throw new CommandError("OUTPUT_FAILED", t("cli.config.exportFailed"));
	}
	return { path, revision };
}

export function createConfigProgram(json: boolean) {
	const global = z
		.literal(true, { error: () => t("cli.config.globalRequired") })
		.describe(t("cli.config.globalOption"));
	return [
		local("config export", {
			description: t("cli.config.exportGlobal"),
			usage: t("cli.config.exportUsage"),
			options: z.object({
				global,
				out: z
					.string()
					.min(1)
					.refine((path) => path !== "-", {
						error: () => t("cli.config.outsideState"),
					})
					.describe(t("cli.config.outputFile")),
			}),
			async run({ options }) {
				const receipt = await exportSettings(options.out);
				writeResult("config export", receipt, {
					json,
					text: t("cli.config.exported", receipt),
				});
			},
		}),
		local("config apply", {
			description: t("cli.config.applyGlobal"),
			usage: t("cli.config.applyUsage"),
			options: z.object({
				global,
				config: z.string().min(1).describe(t("cli.config.globalInput")),
				ifRevision: z
					.string()
					.regex(/^\d+$/, { error: () => t("cli.config.invalidRevision") })
					.transform(Number)
					.pipe(z.int().nonnegative())
					.describe(t("cli.config.expectedRevision")),
			}),
			async run({ options }) {
				const source = await readGlobalInput(options.config);
				const revision = applyLocalConfig(source, options.ifRevision);
				writeResult(
					"config apply",
					{ revision },
					{ json, text: t("cli.config.applied", { revision }) },
				);
			},
		}),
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
