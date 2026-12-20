import { requireTemplateLoginSession } from "@boathook/core";
import { t } from "@boathook/i18n";
import {
	CommandError,
	isCommandError,
	parseCommandInput,
} from "@boathook/plugin-sdk";
import { Errors, type Parser, z } from "incur";
import { selectSession } from "./options.ts";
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
		timeout?: true;
	} & Runner<Parser.parse.ReturnType<A, O>>,
) {
	const schema = (value?: z.ZodObject) =>
		value && z.toJSONSchema(value, { io: "input", unrepresentable: "any" });
	return {
		name,
		description: spec.description,
		usage: spec.usage,
		scope: spec.session === "required" ? ("session" as const) : undefined,
		schema: { args: schema(spec.args), options: schema(spec.options) },
		async execute(argv: string[], target: CommandTarget = {}) {
			if (
				target.tab ||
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
			let input: Parser.parse.ReturnType<A, O>;
			try {
				input = parseCommandInput<A, O>(argv, spec.args, spec.options);
			} catch (error) {
				if (isCommandError(error)) throw error;
				throw new CommandError(
					"INVALID_ARGUMENTS",
					error instanceof Errors.BaseError
						? error.shortMessage
						: String(error),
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
