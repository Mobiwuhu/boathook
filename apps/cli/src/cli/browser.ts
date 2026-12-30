import {
	BUILTIN_COMMANDS,
	readBuiltinCliInput,
	sessionRequest,
} from "@boathook/core/client";
import { commandCall } from "./operands.ts";
import { requireTemplateLoginSession, selectSession } from "./options.ts";
import { writeCommandResponse, writeError } from "./output.ts";
import type { ParsedArgs } from "./parse.ts";

// Both entry points submit exactly one request through the normal session client.
export async function executeBrowser(
	parsed: ParsedArgs,
	operands: string[],
	stdin: Bun.BunFile | undefined,
) {
	const { cmd, tab, step, snapshotId, inputHold, timeout, observe, json } =
		parsed;
	let { session } = parsed;
	let command = cmd;
	try {
		// Resolve the public path before operand and session validation can fail.
		const onCommand = (name: string) => {
			command = name;
		};
		const call = BUILTIN_COMMANDS.has(cmd)
			? commandCall([cmd, ...operands], undefined, onCommand, parsed)
			: undefined;
		session = parsed.draft
			? await requireTemplateLoginSession(parsed.draft)
			: selectSession(session);
		if (!call) {
			const { runPluginCommand } =
				require("./plugins.ts") as typeof import("./plugins.ts");
			return await runPluginCommand({
				...parsed,
				session,
				args: operands,
				onCommand,
			});
		}
		const cwd = process.cwd();
		await readBuiltinCliInput(call, stdin);
		const response = await sessionRequest(session, {
			...call,
			cwd,
			...(tab !== undefined && { tab }),
			...(step !== undefined && { step }),
			...(snapshotId !== undefined && { snapshotId }),
			...(inputHold !== undefined && { inputHold }),
			...(observe && { observe }),
			...(timeout !== undefined && { timeout }),
			json,
		});
		return await writeCommandResponse(command, response, { json, session });
	} catch (error) {
		writeError(command, error, json, session);
		return false;
	}
}
