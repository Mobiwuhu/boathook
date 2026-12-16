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
		.describe("Match the whole value, case sensitively"),
});
const roleOptions = exactOption.extend({
	name: z.string().min(1).optional().describe("Filter by accessible name"),
});
type FindOptions = z.infer<typeof roleOptions>;
const indexArg = z
	.string()
	.regex(/^-?[0-9]+$/)
	.refine(
		(index) => Number.isSafeInteger(Number(index)),
		"Index must be a safe integer",
	)
	.describe("Zero-based index. Negative indexes count from the end.");
const actionArgs = {
	action: z
		.enum(Object.keys(findActions) as (keyof typeof findActions)[])
		.default("click")
		.describe("Action to perform (default: click)"),
	value: z
		.string()
		.optional()
		.describe("Required value for fill. An empty string clears the field."),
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
			? z.string().regex(/^[a-z][a-z0-9-]*$/i, "Provide a valid ARIA role name")
			: z
					.string()
					.min(1)
					.refine(
						(value) => value.trim().length > 0,
						"Provide a non-empty target",
					);
	const args = z.object({
		...(kind === "nth" && { index: indexArg }),
		[operand]: targetArg,
		...actionArgs,
	});
	return parsedPageCommand({
		behavior: findActions.click.behavior,
		syntax: "delimited",
		description: `${description}. The default action is click.`,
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
				throw new Error("--exact requires --name.");
			if (name !== undefined && !name.trim())
				throw new Error("Provide a non-empty accessible name.");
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
								throw new Error("Not enough matches for this index.");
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
		description: "Locate an element and perform an action. Defaults to click.",
		usage:
			"boathook --session NAME find <role|text|label|testid> <target> [click|fill|check|hover|text] [value]\n" +
			"boathook --session NAME find nth <index> <selector> [click|fill|check|hover|text] [value]",
	},
	{
		role: findCommand("role", "Find by ARIA role and optional accessible name"),
		text: findCommand("text", "Find by visible text"),
		label: findCommand("label", "Find a control by associated label"),
		testid: findCommand("testid", "Find by exact data-testid"),
		nth: findCommand(
			"nth",
			"Find a CSS match by index or use a snapshot reference",
		),
	},
);
