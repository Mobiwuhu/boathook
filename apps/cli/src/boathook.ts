import {
	BUILTIN_COMMANDS,
	cliCommandCall,
	requireTemplateLoginSession,
	sessionRequest,
} from "@boathook/core";
import {
	CommandError,
	indexCommands,
	matchCommand,
} from "@boathook/plugin-sdk";
import { completeFromShell } from "./cli/completions.ts";
import { commandHelp, describeCommands, helpFor } from "./cli/discovery.ts";
import { globalFlags, selectSession } from "./cli/options.ts";
import { writeCommandResponse, writeError, writeResult } from "./cli/output.ts";
import { jsonForInvalidGlobalArgs, parseArgs } from "./cli/parse.ts";
import { runPluginCommand } from "./cli/plugins.ts";
import { createProgram } from "./cli/program.ts";

export async function run(argv: string[]): Promise<void> {
	if (argv[0] === "--boathook-daemon") {
		const { runSessionDaemon } = await import("@boathook/core/daemon");
		await runSessionDaemon();
		return;
	}
	if (await completeFromShell(argv)) return;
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
		command = cmd;
		json = parsed.json;
		session = selected;
		const daemonCommand = BUILTIN_COMMANDS.has(cmd);
		const discovery = cmd === "--llms" || cmd === "--llms-full";
		const help =
			["help", "--help", "-h"].includes(cmd) ||
			args.some((arg) => arg === "--help" || arg === "-h");
		if (discovery || help) {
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
				throw new CommandError("COMMAND_NOT_FOUND", `找不到命令 ${name}。`);
			const text =
				name || cmd === "--llms-full"
					? matches.map(commandHelp).join("\n\n")
					: [
							"boathook [global options] <command>",
							`Global options before the command: ${globalFlags.join(" ")}`,
							"Use --session NAME for a session or --draft NAME for a template login draft.",
							"Use --tab NAME or --tab ID to select a tab for this command.",
							"Use --observe before a page action to include a snapshot, requests and page errors.",
							...matches.map((item) => `  ${item.name}  ${item.description}`),
						].join("\n");
			writeResult(
				cmd,
				{ commands: matches, globals: globalFlags },
				{ json, text },
			);
			return;
		}
		if (!daemonCommand) {
			const local = indexCommands(createProgram(json));
			const words = [cmd === "--version" ? "version" : cmd, ...args];
			const match = matchCommand(local, words);
			if (match) {
				command = match.command.name;
				if (separator !== -1)
					throw new CommandError(
						"INVALID_ARGUMENTS",
						"Unexpected -- separator.",
						2,
					);
				await match.command.execute(match.argv, parsed);
				return;
			}
			const group = words.join(" ");
			if (Array.from(local.keys()).some((path) => path.startsWith(`${group} `)))
				throw new CommandError(
					"INVALID_ARGUMENTS",
					`Missing subcommand. Run 'boathook help ${group}' for usage.`,
					2,
				);
			if (cmd !== "plugin")
				throw new CommandError(
					"COMMAND_NOT_FOUND",
					`Unknown command: ${[cmd, args[0]].filter(Boolean).join(" ")}`,
					2,
				);
			if (inputHold || observe)
				throw new CommandError(
					"INVALID_ARGUMENTS",
					"Input holds and observations require a built-in page command.",
					2,
				);
		}
		session = parsed.draft
			? await requireTemplateLoginSession(parsed.draft)
			: selectSession(session);
		const operands = separator === -1 ? args : [...args, "--", ...rawArgs];
		if (!daemonCommand) {
			command = [cmd, args[0]].join(" ");
			await runPluginCommand({
				session,
				args: operands,
				json,
				timeout,
				tab,
				snapshotId,
				onCommand: (name) => {
					command = name;
				},
			});
			return;
		}
		const cwd = process.cwd();
		const call = await cliCommandCall([cmd, ...operands], Bun.stdin);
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
		writeCommandResponse(cmd, response, { json, session });
	} catch (error) {
		writeError(
			command,
			error,
			json ?? jsonForInvalidGlobalArgs(prefix),
			session,
		);
	}
}

if (import.meta.main) await run(process.argv.slice(2));
