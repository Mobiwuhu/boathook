import { z } from "incur";
import { join, split } from "shlex";
import { runFlow } from "../flows/runner.ts";
import {
	commandText,
	jsonResponse,
	markContentText,
	type Response,
} from "../ipc/result.ts";
import {
	invalidArguments,
	parsedSessionCommand,
} from "./definitions/definition.ts";

const argvList = z.array(z.array(z.string()).min(1)).min(1);

export const batchCommand = parsedSessionCommand({
	description: "Run a sequence of commands in the current session",
	usage: `boathook --session NAME batch [--bail] [--omit-command] [--input-json JSON | 'COMMAND' ...]

Each quoted argument is one command. With no command arguments, pipe a JSON array of argument arrays to stdin.
Commands run in order. A failed step makes the batch exit nonzero.
  --bail          Stop at the first failure
  --omit-command  Use zero-based indices instead of command arrays in JSON output`,
	args: z.object({ commands: z.array(z.string()).optional() }),
	options: z.object({
		bail: z.boolean().optional(),
		omitCommand: z.boolean().optional(),
		inputJson: z.string().optional(),
	}),
	async run({
		input,
		request,
		flowRuntime,
		resolveCommand,
	}): Promise<Response> {
		const { bail, omitCommand, inputJson } = input.options;
		let commands: (string | string[])[] = input.args.commands ?? [];
		if (inputJson !== undefined) {
			if (commands.length)
				return invalidArguments("Choose quoted commands or --input-json.");
			try {
				commands = argvList.parse(JSON.parse(inputJson));
			} catch {
				return invalidArguments(
					"Expected a nonempty JSON array of command argument arrays.",
				);
			}
		}
		if (!commands.length)
			return invalidArguments("Provide at least one batch command.");

		const commandWords: (string | string[])[] = [...commands];
		const steps = commands.map((command, index) => ({
			description: `Batch step ${index + 1}`,
			resolve() {
				const words = typeof command === "string" ? split(command) : command;
				commandWords[index] = words;
				return resolveCommand(words);
			},
		}));
		const { results, completed } = await runFlow({ steps }, {}, flowRuntime, {
			continueOnError: !bail,
		});
		const failed = results.findLast(({ passed }) => !passed);
		const failure = failed?.response;
		const attachments = results.flatMap(({ attachments }) => attachments ?? []);
		const stopped = "Batch execution was stopped.";
		const output = request.json
			? jsonResponse(
					results.map(({ response }, index) => ({
						...(omitCommand ? { index } : { command: commandWords[index] }),
						success: response.ok,
						...(response.content && { content: response.content }),
						...(response.ok && { result: response.data }),
						error: response.ok ? null : response.error,
					})),
				)
			: {
					ok: true as const,
					data:
						results
							.map(({ response }, index) => {
								const command = commandWords[index];
								const label =
									omitCommand || command === undefined
										? ""
										: `$ ${typeof command === "string" ? command : join(command)}\n`;
								const body = response.ok
									? commandText(response)
									: `Error: ${response.error}`;
								return (
									label +
									(response.content
										? markContentText(body, response.content)
										: body)
								);
							})
							.join("\n") || (completed ? "" : stopped),
				};
		const evidence = attachments.length ? { attachments } : {};
		if (completed && !failed) return { ...output, ...evidence };
		const code = failure?.ok === false ? failure.code : undefined;
		const interrupted =
			code === "COMMAND_OUTCOME_UNKNOWN" || code === "COMMAND_NOT_STARTED";
		return {
			ok: false,
			code: interrupted ? code : "BATCH_FAILED",
			error: failure?.content
				? "A batch step failed. See the marked step for details."
				: (failed?.error ?? stopped),
			exitCode:
				interrupted && failure?.ok === false
					? failure.exitCode
					: failed
						? 1
						: 3,
			report: output,
			...evidence,
		};
	},
});
