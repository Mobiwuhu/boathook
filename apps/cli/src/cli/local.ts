import {
	CommandError,
	isCommandError,
	parseCommandInput,
} from "@boathook/plugin-sdk";
import { Errors, type Parser, z } from "incur";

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
		run: (input: Parser.parse.ReturnType<A, O>) => unknown;
	},
) {
	const schema = (value?: z.ZodObject) =>
		value && z.toJSONSchema(value, { io: "input", unrepresentable: "any" });
	return {
		name,
		description: spec.description,
		schema: { args: schema(spec.args), options: schema(spec.options) },
		execute(argv: string[]) {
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
			return spec.run(input);
		},
	};
}
