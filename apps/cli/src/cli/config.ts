import { open, realpath, rm } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import {
	applyLocalConfig,
	exportLocalConfig,
	getGlobalSetting,
	inspectSessionConfig,
	parseConfigJson,
	showGlobalConfig,
	stateRoot,
	updateGlobalSetting,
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
	const key = z.string().min(1).describe(t("cli.config.key"));
	const options = z.object({ global });
	async function update(
		command: "config set" | "config unset",
		key: string,
		value?: string,
	) {
		const receipt = await updateGlobalSetting(key, value);
		writeResult(command, receipt, {
			json,
			text: receipt.changed
				? t("cli.config.applied", receipt)
				: t("cli.config.unchanged", receipt),
		});
	}
	return [
		local("config show", {
			description: t("cli.config.showGlobal"),
			usage: t("cli.config.showUsage"),
			options,
			async run() {
				const result = await showGlobalConfig();
				writeResult("config show", result, {
					json,
					text: JSON.stringify(result.settings, null, 2),
				});
			},
		}),
		local("config get", {
			description: t("cli.config.getGlobal"),
			usage: t("cli.config.getUsage"),
			args: z.object({ key }),
			options,
			async run({ args }) {
				const result = await getGlobalSetting(args.key);
				const { value, configured } = result;
				const text =
					value === undefined
						? configured
							? t("cli.config.hidden")
							: t("cli.config.notSet")
						: typeof value === "string"
							? value
							: JSON.stringify(value);
				writeResult("config get", result, { json, text });
			},
		}),
		local("config set", {
			description: t("cli.config.setGlobal"),
			usage: t("cli.config.setUsage"),
			args: z.object({
				assignment: z.string().describe(t("cli.config.assignment")),
			}),
			options,
			async run({ args: { assignment } }) {
				const separator = assignment.indexOf("=");
				if (separator < 1 || separator === assignment.length - 1)
					throw new CommandError(
						"INVALID_ARGUMENTS",
						t("cli.config.assignment"),
						2,
					);
				const input = assignment.slice(separator + 1);
				await update(
					/* i18n-technical: Command name */ "config set",
					assignment.slice(0, separator),
					input === "-" ? (await readGlobalInput("-")).trim() : input,
				);
			},
		}),
		local("config unset", {
			description: t("cli.config.unsetGlobal"),
			usage: t("cli.config.unsetUsage"),
			args: z.object({ key }),
			options,
			async run({ args }) {
				await update(
					/* i18n-technical: Command name */ "config unset",
					args.key,
				);
			},
		}),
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
