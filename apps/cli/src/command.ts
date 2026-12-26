import {
	BUILTIN_COMMANDS,
	readBuiltinCliInput,
	sessionRequest,
} from "@boathook/core/client";
import { t } from "@boathook/i18n";
import {
	CommandError,
	indexCommands,
	matchCommand,
} from "@boathook/plugin-sdk";
import { commandCall } from "./cli/operands.ts";
import { completionFlag, globalFlags, selectSession } from "./cli/options.ts";
import { writeCommandResponse, writeError, writeResult } from "./cli/output.ts";
import { jsonForInvalidGlobalArgs, parseArgs } from "./cli/parse.ts";

async function requireTemplateLoginSession(name: string) {
	const core = require("@boathook/core") as typeof import("@boathook/core");
	return core.requireTemplateLoginSession(name);
}

export async function run(argv: string[]): Promise<void> {
	if (argv[0] === completionFlag) {
		const { completeFromShell } =
			require("./cli/completions.ts") as typeof import("./cli/completions.ts");
		await completeFromShell(argv);
		return;
	}
	const separator = argv.indexOf("--");
	const prefix = separator === -1 ? argv : argv.slice(0, separator);
	const rawArgs = separator === -1 ? [] : argv.slice(separator + 1);
	let command = "boathook";
	let session: string | undefined;
	let json: boolean | undefined;
	try {
		const parsed = parseArgs(prefix);
		const {
			cmd,
			args,
			session: selected,
			tab,
			snapshotId,
			inputHold,
			timeout,
			observe,
		} = parsed;
		json = parsed.json;
		session = selected;
		const daemonCommand = BUILTIN_COMMANDS.has(cmd);
		const discovery = cmd === "--llms" || cmd === "--llms-full";
		const help =
			["help", "--help", "-h"].includes(cmd) ||
			args.some((arg) => arg === "--help" || arg === "-h");
		if (discovery || help) {
			const { commandHelp, describeCommands, helpFor } =
				require("./cli/discovery.ts") as typeof import("./cli/discovery.ts");
			command = discovery ? cmd : "help";
			const pluginHelp = help && (cmd === "help" ? args[0] : cmd) === "plugin";
			if ((discovery || pluginHelp) && parsed.draft)
				session = await requireTemplateLoginSession(parsed.draft);
			const commands = await describeCommands(
				discovery || pluginHelp
					? { session: session ?? process.env.BOATHOOK_SESSION, timeout }
					: undefined,
			);
			const { name, matches } = helpFor(commands, cmd, args);
			if (!matches.length)
				throw new CommandError(
					"COMMAND_NOT_FOUND",
					t("cli.command.commandNotFound", { name }),
				);
			const text =
				name || cmd === "--llms-full"
					? matches.map(commandHelp).join("\n\n")
					: [
							t("cli.command.globalOptionsCommand"),
							t("cli.command.globalOptionsBeforeCommand", {
								globalFlags: globalFlags.join(" "),
							}),
							t("cli.command.useSessionNameSessionOrDraft"),
							t("cli.command.useTabNameOrTabId"),
							t("cli.command.useObserveBeforePageActionInclude"),
							...matches.map((item) => `  ${item.name}  ${item.description}`),
						].join("\n");
			writeResult(
				command,
				{ commands: matches, globals: globalFlags },
				{ json, text },
			);
			return;
		}
		const operands = separator === -1 ? args : [...args, "--", ...rawArgs];
		if (daemonCommand) command = cmd;
		if (!daemonCommand) {
			const { createProgram } =
				require("./cli/program.ts") as typeof import("./cli/program.ts");
			const local = indexCommands(createProgram(json));
			const words = [cmd === "--version" ? "version" : cmd, ...operands];
			const match = matchCommand(local, words);
			if (match) {
				command = match.command.name;
				await match.command.execute(match.argv, parsed);
				return;
			}
			const paths = Array.from(local.keys());
			if (paths.some((path) => path.startsWith(`${cmd} `))) command = cmd;
			const group = words.join(" ");
			if (paths.some((path) => path.startsWith(`${group} `)))
				throw new CommandError(
					"INVALID_ARGUMENTS",
					t("cli.command.missingSubcommandRunHelpUsage", { group }),
					2,
				);
			if (cmd !== "plugin")
				throw new CommandError(
					"COMMAND_NOT_FOUND",
					t("cli.command.unknownCommand", {
						value: [cmd, args[0]].filter(Boolean).join(" "),
					}),
					2,
				);
		}
		// Resolve the public path before operand and session validation can fail.
		const onCommand = (name: string) => {
			command = name;
		};
		const call = daemonCommand
			? commandCall([cmd, ...operands], undefined, onCommand)
			: undefined;
		session = parsed.draft
			? await requireTemplateLoginSession(parsed.draft)
			: selectSession(session);
		if (!call) {
			const { runPluginCommand } =
				require("./cli/plugins.ts") as typeof import("./cli/plugins.ts");
			await runPluginCommand({
				...parsed,
				session,
				args: operands,
				onCommand,
			});
			return;
		}
		const cwd = process.cwd();
		await readBuiltinCliInput(call, Bun.stdin);
		const response = await sessionRequest(session, {
			...call,
			cwd,
			...(tab !== undefined && { tab }),
			...(snapshotId !== undefined && { snapshotId }),
			...(inputHold !== undefined && { inputHold }),
			...(observe && { observe }),
			...(timeout !== undefined && { timeout }),
			json,
		});
		writeCommandResponse(command, response, { json, session });
	} catch (error) {
		writeError(
			command,
			error,
			json ?? jsonForInvalidGlobalArgs(prefix),
			session,
		);
	}
}
