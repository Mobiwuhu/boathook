import { t } from "@boathook/i18n";
import { z } from "incur";
import type { DocumentRoot } from "../../browser/tabs.ts";
import { browserTimeout } from "../../runtime/timeout.ts";
import { findActions } from "../find.ts";
import { resolveElementTarget, runElementAction } from "../locator-actions.ts";
import { commandGroup, parsedPageCommand } from "./definition.ts";

const exactOption = z.object({
	exact: z
		.boolean()
		.optional()
		.describe(t("help.find.matchWholeValueCaseSensitively")),
});
const roleOptions = exactOption.extend({
	name: z
		.string()
		.min(1)
		.optional()
		.describe(t("help.find.filterByAccessibleName")),
});
type FindOptions = z.infer<typeof roleOptions>;
const indexArg = z
	.string()
	.regex(/^-?[0-9]+$/)
	.refine((index) => Number.isSafeInteger(Number(index)), {
		error: () => t("help.find.indexMustBeSafeInteger"),
	})
	.describe(t("help.find.zeroBasedIndexNegativeIndexesCount"));
const actionArgs = {
	action: z
		.enum(Object.keys(findActions) as (keyof typeof findActions)[])
		.default("click")
		.describe(t("help.find.actionPerformDefaultClick")),
	value: z
		.string()
		.optional()
		.describe(t("help.find.requiredValueFillAnEmptyString")),
};
function textQuery(value: string, exact?: boolean) {
	return exact
		? value
		: new RegExp(RegExp.escape(value.trim().replace(/\s+/g, " ")));
}

const semanticLocators = {
	role: (root: DocumentRoot, value: string, options: FindOptions) =>
		root.getByRole(
			value.toLowerCase() as Parameters<DocumentRoot["getByRole"]>[0],
			options,
		),
	text: (root: DocumentRoot, value: string, options: { exact?: boolean }) =>
		root
			.getByText(textQuery(value, options.exact), options)
			.filter({ visible: true }),
	label: (root: DocumentRoot, value: string, options: { exact?: boolean }) =>
		root.getByLabel(textQuery(value, options.exact), options),
	testid: (root: DocumentRoot, value: string) => root.getByTestId(value),
};
type LocatorKind = keyof typeof semanticLocators | "nth";

function findCommand(kind: LocatorKind, description: string) {
	const operand = kind === "nth" ? "selector" : kind;
	const targetArg =
		kind === "role"
			? z.string().regex(/^[a-z][a-z0-9-]*$/i, {
					error: () => t("help.find.provideValidAriaRoleName"),
				})
			: z
					.string()
					.min(1)
					.refine((value) => value.trim().length > 0, {
						error: () => t("help.find.provideNonEmptyTarget"),
					});
	const args = z.object({
		...(kind === "nth" && { index: indexArg }),
		[operand]: targetArg,
		...actionArgs,
	});
	return parsedPageCommand({
		behavior: findActions.click.behavior,
		syntax: "delimited",
		description: t("help.find.defaultActionClick", { description }),
		args,
		options:
			kind === "role"
				? roleOptions
				: kind === "text" || kind === "label"
					? exactOption
					: undefined,
		plan: ({ args, options }) => {
			const { name, exact } = options as FindOptions;
			if (kind === "role" && exact && !name?.trim())
				throw new Error(t("help.find.exactRequiresName"));
			if (name !== undefined && !name.trim())
				throw new Error(t("help.find.provideNonEmptyAccessibleName"));
			const value = (args as Record<string, unknown>)[operand] as string;
			const action = findActions[args.action];
			const runAction = action.prepare(args.value);
			return {
				behavior: action.behavior,
				run: (context) =>
					runElementAction(
						context,
						name ?? value,
						async (root) => {
							if (kind !== "nth")
								return semanticLocators[kind](root, value, options);
							const matches = await resolveElementTarget(root, value);
							const index = Number(args.index);
							if (index >= 0) return matches.nth(index);
							await matches.nth(-index - 1).waitFor({
								state: "attached",
								timeout: browserTimeout(context.executionDeadline),
							});
							const position = (await matches.count()) + index;
							if (position < 0)
								throw new Error(t("help.find.notEnoughMatchesThisIndex"));
							return matches.nth(position);
						},
						runAction,
					),
			};
		},
	});
}

export const findCommands = commandGroup(
	{
		description: t("help.find.locateAnElementAndPerformAn"),
		usage:
			t("help.find.sessionNameFindRoleTextLabel") +
			t("help.find.sessionNameFindNthIndexSelector"),
	},
	{
		role: findCommand("role", t("help.find.findByAriaRoleAndOptional")),
		text: findCommand("text", t("help.find.findByVisibleText")),
		label: findCommand("label", t("help.find.findControlByAssociatedLabel")),
		testid: findCommand("testid", t("help.find.findByExactDataTestid")),
		nth: findCommand("nth", t("help.find.findCssMatchByIndexOr")),
	},
);
