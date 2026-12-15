import {
	BUILTIN_COMMANDS,
	commandCall,
	EVAL_SOURCE_LIMIT,
	requireTemplateLoginSession,
	sessionRequest,
} from "@boathook/core";
import {
	CommandError,
	indexCommands,
	matchCommand,
} from "@boathook/plugin-sdk";
import { completeFromShell, generateCompletions } from "./cli/completions.ts";
import { commandHelp, describeCommands, helpFor } from "./cli/discovery.ts";
import { globalFlags, selectSession } from "./cli/options.ts";
import { writeCommandResponse, writeError, writeResult } from "./cli/output.ts";
import { jsonForInvalidGlobalArgs, parseArgs } from "./cli/parse.ts";
import { runPluginCommand } from "./cli/plugins.ts";
import { createProgram } from "./cli/program.ts";
import { runHttpRead } from "./cli/read.ts";
import { formatVersion } from "./cli/version.ts";

async function evalStdin(): Promise<string> {
	const decoder = new TextDecoder("utf-8", { fatal: true });
	const source: string[] = [];
	let total = 0;
	try {
		for await (const chunk of Bun.stdin.stream()) {
			total += chunk.byteLength;
			if (total > EVAL_SOURCE_LIMIT)
				throw new CommandError(
					"INVALID_ARGUMENTS",
					"The eval source exceeds 128 KiB.",
					2,
				);
			source.push(decoder.decode(chunk, { stream: true }));
		}
		source.push(decoder.decode());
	} catch (error) {
		if (error instanceof CommandError) throw error;
		throw new CommandError(
			"INVALID_ARGUMENTS",
			"Could not read a UTF-8 eval expression from standard input.",
			2,
		);
	}
	return source.join("");
}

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
		const {
			cmd,
			args,
			session: selected,
			tab,
			snapshotId,
			inputHold,
			timeout,
			observe,
			contentBoundaries,
			maxOutput,
		} = parsed;
		command = cmd;
		json = parsed.json;
		session = selected;
		const daemonCommand = BUILTIN_COMMANDS.has(cmd);
		const discovery = cmd === "--llms" || cmd === "--llms-full";
		const help =
			["help", "--help", "-h"].includes(cmd) ||
			args.some((arg) => arg === "--help" || arg === "-h");
		if (!help && !discovery && !daemonCommand && inputHold)
			throw new CommandError(
				"INVALID_ARGUMENTS",
				"An input hold ID requires a built-in page command.",
				2,
			);
		if (
			!help &&
			!discovery &&
			!daemonCommand &&
			cmd !== "plugin" &&
			!(cmd === "config" && args[0] === "inspect") &&
			(selected || tab || snapshotId || observe || timeout !== undefined)
		)
			throw new CommandError(
				"INVALID_ARGUMENTS",
				"Browser selectors cannot target this command.",
				2,
			);
		if (
			!help &&
			!daemonCommand &&
			(tab || snapshotId || observe) &&
			(cmd === "config" ||
				(cmd === "plugin" &&
					["enable", "disable", "list", "install"].includes(args[0] ?? "")))
		)
			throw new CommandError(
				"INVALID_ARGUMENTS",
				"A tab selector requires a browser command.",
				2,
			);
		if (
			!help &&
			!discovery &&
			!daemonCommand &&
			!(
				cmd === "plugin" &&
				!["list", "install", "enable", "disable"].includes(args[0] ?? "")
			) &&
			(contentBoundaries || maxOutput !== undefined)
		)
			throw new CommandError(
				"INVALID_ARGUMENTS",
				"Output options require a session command.",
				2,
			);
		if (!help && !daemonCommand && cmd !== "plugin" && separator !== -1)
			throw new CommandError(
				"INVALID_ARGUMENTS",
				"Unexpected -- separator.",
				2,
			);
		if ((cmd === "version" || cmd === "--version") && !help && args.length)
			throw new CommandError("INVALID_ARGUMENTS", "Usage: boathook version", 2);
		const commandWords = [
			cmd,
			...args,
			...(separator === -1 ? [] : ["--", ...rawArgs]),
		];
		const readCall =
			!help && cmd === "read" ? commandCall(commandWords) : undefined;
		if (readCall && (await runHttpRead(readCall.input ?? {}, parsed))) return;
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
				contentBoundaries,
				maxOutput,
				onCommand: (name) => {
					command = name;
				},
			});
			return;
		}
		if (!daemonCommand) {
			const match = matchCommand(indexCommands(createProgram(json, parsed)), [
				cmd,
				...args,
			]);
			if (!match)
				throw new CommandError(
					"COMMAND_NOT_FOUND",
					`Unknown command: ${[cmd, args[0]].filter(Boolean).join(" ")}`,
					2,
				);
			command = match.command.name;
			await match.command.execute(match.argv);
			return;
		}
		session = selectSession(session);
		const cwd = process.cwd();
		const call = readCall ?? commandCall(commandWords);
		if (cmd === "run" && call.input?.input === "-") {
			if (call.input.inputJson !== undefined)
				throw new CommandError(
					"INVALID_INPUT",
					"请只选择 --input 或 --input-json。",
					2,
				);
			delete call.input.input;
			call.input.inputJson = await Bun.stdin.text();
		}
		if (
			cmd === "batch" &&
			call.input &&
			!call.input.commands &&
			call.input.inputJson === undefined
		) {
			if (process.stdin.isTTY)
				throw new CommandError(
					"INVALID_ARGUMENTS",
					"Provide quoted commands or pipe a JSON array of command arguments.",
					2,
				);
			call.input.inputJson = await Bun.stdin.text();
		}
		if (cmd === "eval" && call.input?.stdin === true) {
			if (
				call.input.expression !== undefined ||
				call.input.base64 !== undefined
			)
				throw new CommandError(
					"INVALID_ARGUMENTS",
					"Choose one of an expression, --stdin or --base64.",
					2,
				);
			delete call.input.stdin;
			call.input.expression = [await evalStdin()];
		}
		const response = await sessionRequest(session, {
			...call,
			cwd,
			...(tab !== undefined && { tab }),
			...(snapshotId !== undefined && { snapshotId }),
			...(inputHold !== undefined && { inputHold }),
			...(observe && { observe }),
			...(contentBoundaries && { contentBoundaries }),
			...(maxOutput !== undefined && { maxOutput }),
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
