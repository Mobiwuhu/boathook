import { readOperands } from "../../apps/cli/src/cli/operands.ts";
import { bindFields } from "../../packages/core/src/commands/call.ts";
import { inputSchema } from "../../packages/core/src/commands/catalog.ts";
import {
	type BuiltinCommand,
	invalidArguments,
} from "../../packages/core/src/commands/definitions/definition.ts";
import { defaultTarget } from "../../packages/core/src/commands/target.ts";
import type { Request } from "../../packages/core/src/ipc/protocol.ts";

/** Exercise CLI tokenization and the same named call as the dispatcher. */
export function prepareCli<T extends BuiltinCommand>(
	definition: T,
	name: string,
	argv: string[],
	globals?: Pick<Request, "tab">,
) {
	const contract = {
		name,
		target: definition.target ?? defaultTarget(definition.scope),
		syntax: definition.syntax,
		schema: inputSchema(definition),
	};
	try {
		const { input } = readOperands(contract, argv, globals);
		return definition.prepare(name, bindFields(contract, input)) as ReturnType<
			T["prepare"]
		>;
	} catch (error) {
		return invalidArguments(String(error));
	}
}
