import { t } from "@boathook/i18n";
import type { ParsedInput } from "@boathook/plugin-sdk";
import { compileSafePattern } from "@boathook/plugin-sdk/utilities";
import { z } from "zod";
import { type AssertCondition, handleAssert } from "../assert.ts";
import { commandGroup, parsedPageCommand, readPage } from "./definition.ts";

function condition<A extends z.ZodObject>(
	description: string,
	args: A,
	build: (args: ParsedInput<A, undefined>["args"]) => AssertCondition,
) {
	return parsedPageCommand<A>({
		behavior: readPage,
		description,
		args,
		syntax: "delimited",
		plan: ({ args }) => {
			const condition = build(args);
			return {
				run: ({ target, request }) =>
					handleAssert(target(), condition, request.json),
			};
		},
	});
}
const selector = z.string().trim().min(1);
const text = z.string().min(1);

export const assertCommands = commandGroup(
	{
		description: t("help.assert.assertConditionInSelectedDocument"),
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
	},
);
