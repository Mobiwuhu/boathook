import { compileSafePattern } from "@boathook/plugin-sdk/utilities";
import { type Parser, z } from "incur";
import type { AssertCondition } from "../../config/schema.ts";
import {
	flowVariableAssignment,
	parseAssignments,
} from "../../flows/variables.ts";
import { handleAssert } from "../assert.ts";
import { commandGroup, parsedPageCommand, readPage } from "./definition.ts";

function condition<A extends z.ZodObject>(
	description: string,
	args: A,
	build: (
		args: Parser.parse.ReturnType<A, undefined>["args"],
	) => AssertCondition,
) {
	return parsedPageCommand<A>({
		behavior: readPage,
		description,
		args,
		syntax: "delimited",
		plan: ({ args }) => {
			const condition = build(args);
			return {
				run: ({ target, executionDeadline }) =>
					handleAssert(null, target(), { condition }, executionDeadline),
			};
		},
	});
}
const selector = z.string().trim().min(1);
const text = z.string().min(1);
export const assertCommands = commandGroup(
	{
		description:
			"Assert a condition in the selected document or check a configured permission",
		usage: `boathook --session NAME assert <condition> [arguments]

Element assertions require one match. Only element-count accepts multiple matches.
A missing selector satisfies not-visible. A stale reference fails.`,
	},
	{
		visible: condition(
			"Check element visibility",
			z.object({ selector }),
			({ selector }) => ({ visible: selector }),
		),
		"not-visible": condition(
			"Check that an element is hidden or absent",
			z.object({ selector }),
			({ selector }) => ({ notVisible: selector }),
		),
		"text-contains": condition(
			"Check for case-sensitive document text",
			z.object({ text }),
			({ text }) => ({ textContains: text }),
		),
		"text-not-contains": condition(
			"Check that document text is absent",
			z.object({ text }),
			({ text }) => ({ textNotContains: text }),
		),
		"url-contains": condition(
			"Check for a URL substring",
			z.object({ substring: text }),
			({ substring }) => ({ urlContains: substring }),
		),
		"url-pattern": condition(
			"Match a URL against a regular expression",
			z.object({ pattern: text }),
			({ pattern }) => {
				compileSafePattern(pattern);
				return { urlPattern: pattern };
			},
		),
		"element-text": condition(
			"Check the text of one element",
			z.object({ selector, text }),
			({ selector, text }) => ({ elementText: { selector, contains: text } }),
		),
		"element-count": condition(
			"Check how many elements match",
			z.object({
				selector,
				count: z
					.string()
					.regex(/^\d+$/)
					.transform(Number)
					.pipe(z.number().int().nonnegative()),
			}),
			({ selector, count }) => ({ elementCount: { selector, count } }),
		),
		permission: parsedPageCommand({
			behavior: { effect: "invalidate" },
			description:
				"Open a configured permission page and check for granted or denied access",
			args: z.object({ name: text, direction: z.enum(["granted", "denied"]) }),
			options: z.object({ var: z.array(flowVariableAssignment).optional() }),
			run: ({ page, config, executionDeadline, input }) =>
				handleAssert(
					config,
					page,
					{ permission: input.args, vars: parseAssignments(input.options.var) },
					executionDeadline,
				),
		}),
	},
);
