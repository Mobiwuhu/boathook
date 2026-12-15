import { z } from "incur";
import type { DocumentRoot } from "../../browser/tabs.ts";
import { findActions, handleFind } from "../find.ts";
import { locatorAction } from "../locator-actions.ts";
import { parsedPageCommand, sessionCommandGroup } from "./definition.ts";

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
		.enum(findActions)
		.optional()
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
	placeholder: (root: DocumentRoot, value: string) =>
		root.getByPlaceholder(value, { exact: true }),
	alt: (root: DocumentRoot, value: string) =>
		root.getByAltText(value, { exact: true }),
	title: (root: DocumentRoot, value: string) =>
		root.getByTitle(value, { exact: true }),
	testid: (root: DocumentRoot, value: string) => root.getByTestId(value),
};
type LocatorKind = keyof typeof semanticLocators | "first" | "last" | "nth";

function findCommand(kind: LocatorKind, description: string) {
	const positional = kind === "first" || kind === "last" || kind === "nth";
	const operand = positional ? "selector" : kind;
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
		effect: "activate",
		inputUse: "pointer",
		syntax: "delimited",
		description,
		args,
		options:
			kind === "role" ? roleOptions : positional ? undefined : exactOption,
		plan: ({ args, options }) => {
			const { name, exact } = options as FindOptions;
			if (kind === "role" && exact && !name?.trim())
				throw new Error("--exact requires --name.");
			if (name !== undefined && !name.trim())
				throw new Error("Provide a non-empty accessible name.");
			if (args.action === "fill" && args.value === undefined)
				throw new Error("The fill action requires a value.");
			if (args.action !== "fill" && args.value !== undefined)
				throw new Error("Only the fill action accepts a value.");
			if (args.action === "text")
				return {
					behavior: {
						keepsSnapshot: true,
						content: { source: "document", mediaType: "text/plain" },
					},
				};
			if (args.action === "hover" || args.action === "fill")
				return {
					behavior: {
						effect: "change",
						inputUse: args.action === "fill" ? "keyboard" : "pointer",
					},
				};
			return {};
		},
		run: ({ target, executionDeadline, request, input: { args, options } }) => {
			const root = target();
			const value = (args as Record<string, unknown>)[operand] as string;
			const { name } = options as FindOptions;
			const receipt = { deadline: executionDeadline, json: !!request.json };
			const perform = (locator: ReturnType<DocumentRoot["locator"]>) =>
				handleFind(
					root,
					locator,
					name ?? value,
					args.action,
					args.value,
					receipt,
				);
			if (positional) {
				const index =
					kind === "nth" ? Number(args.index) : kind === "first" ? 0 : -1;
				return locatorAction(root, "click", value, {}, (locator) =>
					perform(locator.nth(index)),
				);
			}
			return perform(semanticLocators[kind](root, value, options));
		},
	});
}

export const findCommands = sessionCommandGroup(
	{
		description: "Locate an element and act on it",
		usage:
			"boathook --session NAME find <locator> <target> [click|fill|check|hover|text] [value]\n" +
			"boathook --session NAME find nth <index> <selector> [click|fill|check|hover|text] [value]",
	},
	{
		role: findCommand("role", "Find by ARIA role and optional accessible name"),
		text: findCommand("text", "Find by visible text"),
		label: findCommand("label", "Find a control by associated label"),
		placeholder: findCommand("placeholder", "Find by placeholder text"),
		alt: findCommand("alt", "Find by alt text"),
		title: findCommand("title", "Find by element title attribute"),
		testid: findCommand("testid", "Find by exact data-testid"),
		first: findCommand(
			"first",
			"Find the first CSS match or use a snapshot reference",
		),
		last: findCommand(
			"last",
			"Find the last CSS match or use a snapshot reference",
		),
		nth: findCommand(
			"nth",
			"Find a CSS match by index or use a snapshot reference",
		),
	},
);
