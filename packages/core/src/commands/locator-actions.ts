import { t } from "@boathook/i18n";
import { pluginError } from "@boathook/plugin-sdk";
import type { Locator, Page } from "playwright";
import { z } from "zod";
import { UnsettledInput } from "../browser/input-holds.ts";
import { attachedTarget } from "../browser/refs.ts";
import type { DocumentRoot } from "../browser/tabs.ts";
import {
	type CommandReport,
	jsonResponse,
	type Response,
} from "../ipc/result.ts";
import { handleClick } from "./click.ts";
import {
	type PageBehavior,
	type PageInvocation,
	readPage,
} from "./definitions/definition.ts";
import { readProperty } from "./dom-read.ts";
import { handleFill } from "./fill.ts";
import { handleHover } from "./hover.ts";
import { handleCheck } from "./keyboard.ts";
import { type ClickInput, clickModifiers } from "./pointer.ts";

const textRoles = ["textbox", "searchbox", "combobox", "spinbutton"] as const;
const checkedRoles = [
	"checkbox",
	"radio",
	"switch",
	"menuitemcheckbox",
	"menuitemradio",
] as const;
const roles = {
	click: ["button", "link", "menuitem", "tab"],
	fill: textRoles,
	type: textRoles,
	focus: [
		...textRoles,
		...checkedRoles,
		"button",
		"link",
		"menuitem",
		"tab",
		"listbox",
	],
	check: checkedRoles,
	uncheck: checkedRoles,
	select: ["combobox", "listbox"],
} as const;
export type Action = keyof typeof roles;
type Role = Parameters<DocumentRoot["getByRole"]>[0];
export type TargetOptions = {
	name?: string;
	exact?: boolean;
	index?: string;
};

export function namedElementTarget(
	page: DocumentRoot,
	actions: readonly Action[],
	name: string,
	exact = false,
) {
	const matchingRoles = new Set<Role>(
		actions.flatMap((action) => roles[action]),
	);
	const locator = Array.from(matchingRoles)
		.map((role) => page.getByRole(role, { name, exact }))
		.reduce((a, b) => a.or(b));
	return actions.some((action) => action !== "click")
		? locator
				.or(page.getByLabel(name, { exact }))
				.or(page.getByPlaceholder(name, { exact }))
		: locator;
}

export async function resolveElementTarget(
	page: DocumentRoot,
	target: string,
	action?: Action,
	{ name, exact, index }: TargetOptions = {},
): Promise<Locator> {
	let locator: Locator;
	if (name && action) {
		locator = namedElementTarget(page, [action], name, exact);
	} else {
		locator = await attachedTarget(page, target);
	}
	return index === undefined ? locator : locator.nth(Number(index));
}

export type FieldReply = (data: object, text: () => string) => CommandReport;

export type ElementInvocation = {
	page: DocumentRoot;
	tabPage: Page;
	locator: Locator;
	target: string;
	request: PageInvocation["request"];
	fieldReply: FieldReply;
};

export async function runElementAction(
	context: Pick<PageInvocation, "target" | "page" | "request">,
	target: string,
	locate: (root: DocumentRoot) => Locator | Promise<Locator>,
	run: (element: ElementInvocation) => Promise<Response>,
	fieldReply: FieldReply = (data, text) =>
		context.request.json ? jsonResponse(data) : { ok: true, data: text() },
): Promise<Response> {
	try {
		const page = context.target();
		// Use Playwright's strictness and actionability checks on the final operation.
		return await run({
			page,
			tabPage: context.page,
			locator: await locate(page),
			target,
			request: context.request,
			fieldReply,
		});
	} catch (error) {
		if (error instanceof UnsettledInput) throw error;
		return pluginError(error);
	}
}

function setChecked(checked: boolean) {
	return {
		behavior: { effect: "change", inputUse: "pointer" } satisfies PageBehavior,
		run: ({ locator, fieldReply }: ElementInvocation) =>
			handleCheck(locator, checked, fieldReply),
	};
}

function clickBehavior(options: ClickInput = {}): PageBehavior {
	const modifiers = clickModifiers(options);
	return {
		effect: "activate",
		inputUse: modifiers ? { modifiers } : "pointer",
	};
}

export const elementActions = {
	click: {
		behavior: clickBehavior(),
		plan: clickBehavior,
		run: (
			{ page, locator, target, request }: ElementInvocation,
			input: ClickInput & { near?: string } = {},
			double = false,
		) =>
			handleClick(page, locator, target, {
				request,
				near: input.near,
				input,
				double,
			}),
	},
	fill: {
		behavior: { effect: "change", inputUse: "keyboard" } satisfies PageBehavior,
		value: z
			.string()
			.describe(t("commands.locatorActions.anEmptyStringClearsField")),
		run: ({ locator, fieldReply }: ElementInvocation, value: string) =>
			handleFill(locator, value, fieldReply),
	},
	check: setChecked(true),
	uncheck: setChecked(false),
	hover: {
		behavior: { effect: "change", inputUse: "pointer" } satisfies PageBehavior,
		run: ({ locator, target, request }: ElementInvocation, duration = 0) =>
			handleHover(locator, target, duration, request),
	},
	text: {
		behavior: readPage,
		run: ({ locator, request }: ElementInvocation) =>
			readProperty(locator, "text", !!request.json),
	},
};
