import { bindFields, type CommandContract } from "@boathook/core/client";
import { t } from "@boathook/i18n";
import {
	CommandError,
	isCommandError,
	type ParsedInput,
} from "@boathook/plugin-sdk";
import { z } from "zod";
import { readOperands } from "./operands.ts";
import { requireTemplateLoginSession, selectSession } from "./options.ts";
import type { CommandTarget } from "./parse.ts";

type Runner<Input> =
	| {
			session: "required";
			run: (
				input: Input,
				target: { session: string; timeout?: number },
			) => unknown;
	  }
	| {
			session?: "optional";
			run: (
				input: Input,
				target: { session?: string; timeout?: number },
			) => unknown;
	  };

type Schema = z.ZodObject | undefined;
export function local<
	A extends Schema = undefined,
	O extends Schema = undefined,
>(
	name: string,
	spec: {
		description: string;
		args?: A;
		options?: O;
		usage?: string;
		syntax?: CommandContract["syntax"];
		timeout?: true;
	} & Runner<ParsedInput<A, O>>,
) {
	const schema = (value?: z.ZodObject) =>
		value && z.toJSONSchema(value, { io: "input", unrepresentable: "any" });
	const contract = {
		name,
		syntax: spec.syntax,
		schema: { args: schema(spec.args), options: schema(spec.options) },
	};
	return {
		...contract,
		description: spec.description,
		usage: spec.usage,
		scope: spec.session === "required" ? ("session" as const) : undefined,
		async execute(argv: string[], target: CommandTarget = {}) {
			if (
				target.tab ||
				target.step ||
				target.snapshotId ||
				target.observe ||
				target.inputHold ||
				(!spec.session && (target.session || target.draft)) ||
				(target.timeout !== undefined && !spec.timeout)
			)
				throw new CommandError(
					"INVALID_ARGUMENTS",
					t("cli.local.unsupportedBrowserOptions", { name }),
					2,
				);
			let input: ParsedInput<A, O>;
			try {
				const { input: named } = readOperands(contract, argv);
				const fields = bindFields(contract, named);
				input = {
					args: spec.args?.parse(fields.args) ?? {},
					options: spec.options?.parse(fields.options) ?? {},
				} as ParsedInput<A, O>;
			} catch (error) {
				if (isCommandError(error)) throw error;
				throw new CommandError(
					"INVALID_ARGUMENTS",
					error instanceof z.ZodError ? z.prettifyError(error) : String(error),
					2,
				);
			}
			const { timeout } = target;
			const session = !spec.session
				? undefined
				: target.draft
					? await requireTemplateLoginSession(target.draft)
					: (target.session ?? process.env.BOATHOOK_SESSION);
			if (spec.session === "required")
				return spec.run(input, { session: selectSession(session), timeout });
			if (timeout !== undefined && !session)
				throw new CommandError(
					"INVALID_ARGUMENTS",
					t("cli.local.timeoutRequiresSession"),
					2,
				);
			return spec.run(input, { session, timeout });
		},
	};
}
