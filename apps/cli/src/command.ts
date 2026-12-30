import { BUILTIN_COMMANDS } from "@boathook/core/client";
import { t } from "@boathook/i18n";
import {
	CommandError,
	indexCommands,
	matchCommand,
} from "@boathook/plugin-sdk";
import { executeBrowser } from "./cli/browser.ts";
import {
	completionFlag,
	globalFlags,
	requireTemplateLoginSession,
} from "./cli/options.ts";
import { writeError, writeResult } from "./cli/output.ts";
import { jsonForInvalidGlobalArgs, parseCommandLine } from "./cli/parse.ts";

export async function run(argv: string[]): Promise<void> {
	if (argv[0] === completionFlag) {
		const { completeFromShell } =
			require("./cli/completions.ts") as typeof import("./cli/completions.ts");
		await completeFromShell(argv);
		return;
	}
	let command = "boathook";
	let session: string | undefined;
	let json: boolean | undefined;
	try {
		const { parsed, help, operands } = parseCommandLine(argv);
		const { cmd, args, session: selected, timeout } = parsed;
		json = parsed.json;
		session = selected;
		const daemonCommand = BUILTIN_COMMANDS.has(cmd);
		const discovery = cmd === "--llms" || cmd === "--llms-full";
		if (discovery || help) {
			const { commandHelp, describeCommands, helpFor, flattenCommands } =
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
					? (cmd === "--llms-full" && !name
							? flattenCommands(matches, true)
							: matches
						)
							.map(commandHelp)
							.join("\n\n")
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
		if (!daemonCommand) {
			const { createProgram } =
				require("./cli/program.ts") as typeof import("./cli/program.ts");
			const words = [cmd === "--version" ? "version" : cmd, ...operands];
			const local = indexCommands(createProgram(json, words[0]));
			const match = matchCommand(local, words);
			if (match) {
				command = match.command.name;
				await match.command.execute(match.argv, parsed);
				return;
			}
			const paths = Array.from(local.keys());
			// Report the deepest known group without echoing unrecognized operands.
			let group = "";
			for (const word of words) {
				const prefix = group ? `${group} ${word}` : word;
				if (!paths.some((path) => path.startsWith(`${prefix} `))) break;
				group = prefix;
			}
			if (group) command = group;
			if (group && group === words.join(" "))
				throw new CommandError(
					"INVALID_ARGUMENTS",
					t("cli.command.missingSubcommandRunHelpUsage", { group }),
					2,
				);
			if (cmd !== "plugin")
				throw new CommandError(
					"COMMAND_NOT_FOUND",
					group
						? t("cli.command.unknownSubcommand", { group })
						: t("cli.command.unknownCommand", {
								value: [cmd, args[0]].filter(Boolean).join(" "),
							}),
					2,
				);
		}
		await executeBrowser(parsed, operands, Bun.stdin);
	} catch (error) {
		writeError(command, error, json ?? jsonForInvalidGlobalArgs(argv), session);
	}
}
