import { t } from "@boathook/i18n";
import { compileSafePattern } from "@boathook/plugin-sdk/utilities";
import { type Parser, z } from "incur";
import type { AssertCondition } from "../../config/schema.ts";
import { handleAssert } from "../assert.ts";
import { commandGroup, parsedPageCommand, readDocument } from "./definition.ts";

function condition<A extends z.ZodObject>(
	description: string,
	args: A,
	build: (
		args: Parser.parse.ReturnType<A, undefined>["args"],
	) => AssertCondition,
) {
	return parsedPageCommand<A>({
		behavior: readDocument,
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
const variableAssignment = z.string().regex(/^\w+=.*$/s, {
	error: () => t("commands.assert.expectedKeyValueWordCharacterKey"),
});

function parseAssignments(values: string[] = []): Record<string, string> {
	return Object.fromEntries(
		values.map((value) => {
			const equals = value.indexOf("=");
			return [value.slice(0, equals), value.slice(equals + 1)];
		}),
	);
}

export const assertCommands = commandGroup(
	{
		description: t("help.assert.assertConditionInSelectedDocumentOr"),
		usage: t("help.assert.sessionNameAssertConditionArgumentsElement"),
	},
	{
		visible: condition(
			t("help.assert.checkElementVisibility"),
			z.object({ selector }),
			({ selector }) => ({ visible: selector }),
		),
		"not-visible": condition(
			t("help.assert.checkThatAnElementHiddenOr"),
			z.object({ selector }),
			({ selector }) => ({ notVisible: selector }),
		),
		"text-contains": condition(
			t("help.assert.checkCaseSensitiveDocumentText"),
			z.object({ text }),
			({ text }) => ({ textContains: text }),
		),
		"text-not-contains": condition(
			t("help.assert.checkThatDocumentTextAbsent"),
			z.object({ text }),
			({ text }) => ({ textNotContains: text }),
		),
		"url-contains": condition(
			t("help.assert.checkUrlSubstring"),
			z.object({ substring: text }),
			({ substring }) => ({ urlContains: substring }),
		),
		"url-pattern": condition(
			t("help.assert.matchUrlAgainstRegularExpression"),
			z.object({ pattern: text }),
			({ pattern }) => {
				compileSafePattern(pattern);
				return { urlPattern: pattern };
			},
		),
		"element-text": condition(
			t("help.assert.checkTextOneElement"),
			z.object({ selector, text }),
			({ selector, text }) => ({ elementText: { selector, contains: text } }),
		),
		"element-count": condition(
			t("help.assert.checkHowManyElementsMatch"),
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
			description: t("help.assert.openConfiguredPermissionPageAndCheck"),
			args: z.object({ name: text, direction: z.enum(["granted", "denied"]) }),
			options: z.object({ var: z.array(variableAssignment).optional() }),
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
