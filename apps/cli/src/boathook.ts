import {
	BUILTIN_COMMANDS,
	prepareCommandArgs,
	requireTemplateLoginSession,
	sessionRequest,
} from "@boathook/core";
import { CommandError } from "@boathook/plugin-sdk";
import { completeFromShell, generateCompletions } from "./cli/completions.ts";
import {
	commandHelp,
	describeCommands,
	helpFor,
	validateManagement,
} from "./cli/discovery.ts";
import { globalFlags, selectSession } from "./cli/options.ts";
import { writeCommandResponse, writeError, writeResult } from "./cli/output.ts";
import { jsonForInvalidGlobalArgs, parseArgs } from "./cli/parse.ts";
import { runPluginCommand } from "./cli/plugins.ts";
import { createProgram } from "./cli/program.ts";
import { formatVersion } from "./cli/version.ts";

async function run(argv: string[]): Promise<void> {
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
		const { cmd, args, session: selected, tab, snapshotId, timeout } = parsed;
		command = cmd;
		json = parsed.json;
		session = selected;
		const daemonCommand = BUILTIN_COMMANDS.has(cmd);
		const discovery = cmd === "--llms" || cmd === "--llms-full";
		const help =
			["help", "--help", "-h"].includes(cmd) ||
			args.some((arg) => arg === "--help" || arg === "-h");
		if (
			!help &&
			!discovery &&
			!daemonCommand &&
			cmd !== "plugin" &&
			!(cmd === "config" && args[0] === "inspect") &&
			(selected || tab || snapshotId || timeout !== undefined)
		)
			throw new CommandError(
				"INVALID_ARGUMENTS",
				"Browser selectors cannot target this command.",
				2,
			);
		if (
			!help &&
			!daemonCommand &&
			(tab || snapshotId) &&
			(cmd === "config" ||
				(cmd === "plugin" &&
					["enable", "disable", "list", "install"].includes(args[0] ?? "")))
		)
			throw new CommandError(
				"INVALID_ARGUMENTS",
				"A tab selector requires a browser command.",
				2,
			);
		if (!help && cmd !== "run" && cmd !== "plugin" && separator !== -1)
			throw new CommandError(
				"INVALID_ARGUMENTS",
				"Unexpected -- separator.",
				2,
			);
		if ((cmd === "version" || cmd === "--version") && !help && args.length)
			throw new CommandError("INVALID_ARGUMENTS", "Usage: boathook version", 2);
		const pluginHelp = help && (cmd === "help" ? args[0] : cmd) === "plugin";
		if (parsed.draft && (!help || pluginHelp)) {
			if (
				!daemonCommand &&
				!pluginHelp &&
				!discovery &&
				!(cmd === "plugin" && args[0] !== "install")
			)
				throw new CommandError(
					"INVALID_ARGUMENTS",
					"命令前的 --draft NAME 只选择登录草稿。派生会话请用 session start NAME --template TEMPLATE。",
				);
			session = await requireTemplateLoginSession(parsed.draft);
		}
		if (!help && (cmd === "--version" || cmd === "version")) {
			const version = formatVersion();
			writeResult("version", { version }, { json, text: version });
			return;
		}
		if (discovery || help || cmd === "completions") {
			if (!help && cmd === "completions") {
				if (args.length > 1)
					throw new CommandError("INVALID_ARGUMENTS", "Expected one shell.", 2);
				const script = generateCompletions(args[0] ?? "bash");
				if (!script)
					throw new CommandError("INVALID_SHELL", "请使用 bash、zsh 或 fish。");
				writeResult(cmd, { script }, { json, text: script.trimEnd() });
				return;
			}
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
							...matches.map((item) => `  ${item.name}  ${item.description}`),
						].join("\n");
			writeResult(
				cmd,
				{ commands: matches, globals: globalFlags },
				{ json, text },
			);
			return;
		}
		if (cmd === "plugin") {
			session ??=
				args[0] === "install" ? undefined : process.env.BOATHOOK_SESSION;
			command = [cmd, ...args.slice(0, 1)].join(" ");
			await runPluginCommand({
				session,
				args: separator === -1 ? args : [...args, "--", ...rawArgs],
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
		if (!daemonCommand) {
			if (
				["config", "session", "template", "ci"].includes(cmd) &&
				args[0] &&
				!args[0].startsWith("-")
			)
				command = `${cmd} ${args[0]}`;
			// Incur reserves these flags when serving its native commands.
			if (args.includes("--json"))
				throw new CommandError(
					"INVALID_ARGUMENTS",
					`请把 --json 放在命令前面。`,
				);
			await validateManagement(
				command,
				args.slice(command.includes(" ") ? 1 : 0),
			);
			let output = "";
			let exitCode = 0;
			const program = createProgram(json, parsed);
			await program.serve(["--format", "json", cmd, ...args], {
				stdout: (chunk) => {
					output += chunk;
				},
				exit: (code) => {
					exitCode = code;
				},
			});
			if (exitCode !== 0) {
				let failure: {
					code?: string;
					message?: string;
					fieldErrors?: unknown;
				} = {};
				try {
					failure = JSON.parse(output);
				} catch {
					/* Use captured diagnostic text. */
				}
				const code = failure.code ?? "INVALID_ARGUMENTS";
				writeError(
					command,
					new CommandError(
						code,
						failure.message ?? output.trim(),
						code === "VALIDATION_ERROR" ? 2 : exitCode,
					),
					json,
					session,
					{ fieldErrors: failure.fieldErrors },
				);
			}
			return;
		}
		session = selectSession(session);
		const cwd = process.cwd();
		const response = await sessionRequest(session, {
			cmd,
			args: await prepareCommandArgs(
				cmd,
				separator === -1 ? args : [...args, "--", ...rawArgs],
				cwd,
				() => Bun.stdin.text(),
			),
			cwd,
			...(tab !== undefined && { tab }),
			...(snapshotId !== undefined && { snapshotId }),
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
