import { CommandError, pluginError } from "@boathook/plugin-sdk";
import type { Locator } from "playwright";
import { resolveLocator } from "../browser/refs.ts";
import type { DocumentRoot } from "../browser/tabs.ts";
import type { Response } from "../ipc/result.ts";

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
	selector?: string;
	exact?: boolean;
	index?: string;
	near?: string;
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

export async function locatorAction(
	page: DocumentRoot,
	action: Action,
	target: string,
	options: TargetOptions,
	run: (locator: Locator) => Promise<Response>,
): Promise<Response> {
	try {
		const { name, exact, index } = options;
		let locator: Locator;
		if (name) {
			locator = namedLocator(page, roles[action], name, exact);
			if (action !== "click")
				locator = locator
					.or(page.getByLabel(name, { exact }))
					.or(page.getByPlaceholder(name, { exact }));
		} else {
			const result = resolveLocator(page, target);
			if ("error" in result)
				return { ok: false, error: result.error, code: "STALE_REF" };
			locator = result.locator;
			if (target.startsWith("@")) {
				if ((await locator.count()) !== 1)
					return {
						ok: false,
						code: "STALE_REF",
						error:
							"The original node is detached or replaced. Run snapshot again.",
					};
			}
		}
		if (index !== undefined) locator = locator.nth(Number(index));
		// Keep Playwright's strictness and actionability checks on the final operation.
		return await run(locator);
	} catch (err) {
		if (err instanceof CommandError) return pluginError(err);
		return {
			ok: false,
			error: err instanceof Error ? err.message : String(err),
		};
	}
}
