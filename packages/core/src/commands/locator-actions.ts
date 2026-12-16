import { pluginError } from "@boathook/plugin-sdk";
import type { Locator, Page } from "playwright";
import { requireAttachedRef, targetLocator } from "../browser/refs.ts";
import type { DocumentRoot } from "../browser/tabs.ts";
import type { Response } from "../ipc/result.ts";
import { handleClick } from "./click.ts";
import type { PageBehavior, PageInvocation } from "./definitions/definition.ts";
import { readProperty } from "./dom-read.ts";
import { handleFill } from "./fill.ts";
import { handleHover } from "./hover.ts";
import { handleCheck } from "./keyboard.ts";
import type { ClickInput } from "./pointer.ts";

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

export function namedLocator(
	page: DocumentRoot,
	roles: readonly Role[],
	name: string,
	exact = false,
) {
	return roles
		.map((role) => page.getByRole(role, { name, exact }))
		.reduce((a, b) => a.or(b));
}

export async function resolveElementTarget(
	page: DocumentRoot,
	target: string,
	action?: Action,
	{ name, exact, index }: TargetOptions = {},
): Promise<Locator> {
	let locator: Locator;
	if (name && action) {
		locator = namedLocator(page, roles[action], name, exact);
		if (action !== "click")
			locator = locator
				.or(page.getByLabel(name, { exact }))
				.or(page.getByPlaceholder(name, { exact }));
	} else {
		locator = targetLocator(page, target);
		if (target.startsWith("@")) requireAttachedRef(await locator.count());
	}
	return index === undefined ? locator : locator.nth(Number(index));
}

export type ElementInvocation = {
	page: DocumentRoot;
	tabPage: Page;
	locator: Locator;
	target: string;
	deadline?: number;
	signal?: AbortSignal;
	json: boolean;
};

export async function runElementAction(
	context: PageInvocation,
	target: string,
	locate: (root: DocumentRoot) => Locator | Promise<Locator>,
	run: (element: ElementInvocation) => Promise<Response>,
): Promise<Response> {
	try {
		const page = context.target();
		// Use Playwright's strictness and actionability checks on the final operation.
		return await run({
			page,
			tabPage: context.page,
			locator: await locate(page),
			target,
			deadline: context.executionDeadline,
			signal: context.signal,
			json: !!context.request.json,
		});
	} catch (error) {
		return pluginError(error);
	}
}

function setChecked(checked: boolean) {
	return {
		behavior: { effect: "change", inputUse: "pointer" } satisfies PageBehavior,
		run: ({ locator, deadline, signal, json }: ElementInvocation) =>
			handleCheck(locator, checked, { deadline, signal, json }),
	};
}

function clickBehavior(options: ClickInput = {}): PageBehavior {
	return {
		effect: "activate",
		inputUse: options.modifiers === undefined ? "pointer" : "unheld",
	};
}

export const elementActions = {
	click: {
		behavior: clickBehavior(),
		plan: clickBehavior,
		run: (
			{ page, locator, target, deadline }: ElementInvocation,
			input: ClickInput & { near?: string } = {},
			double = false,
		) =>
			handleClick(page, locator, target, {
				near: input.near,
				deadline,
				input,
				double,
			}),
	},
	fill: {
		behavior: { effect: "change", inputUse: "keyboard" } satisfies PageBehavior,
		run: ({ locator, json }: ElementInvocation, value: string) =>
			handleFill(locator, value, json),
	},
	check: setChecked(true),
	uncheck: setChecked(false),
	hover: {
		behavior: { effect: "change", inputUse: "pointer" } satisfies PageBehavior,
		run: (
			{ locator, target, deadline, signal }: ElementInvocation,
			duration = 0,
		) => handleHover(locator, target, deadline, duration, signal),
	},
	text: {
		behavior: { keepsSnapshot: true } satisfies PageBehavior,
		run: ({ locator, json, deadline }: ElementInvocation) =>
			readProperty(locator, "text", json, deadline),
	},
};
