import { t } from "@boathook/i18n";
import type { Response } from "../ipc/result.ts";
import type { PageBehavior } from "./definitions/definition.ts";
import { type ElementInvocation, elementActions } from "./locator-actions.ts";

function withoutValue(action: {
	behavior: PageBehavior;
	run: (element: ElementInvocation) => Promise<Response>;
}) {
	return {
		behavior: action.behavior,
		prepare(value?: string) {
			if (value !== undefined)
				throw new Error(t("commands.find.thisActionDoesNotAcceptValue"));
			return (element: ElementInvocation) => action.run(element);
		},
	};
}

export const findActions = {
	click: withoutValue(elementActions.click),
	fill: {
		behavior: elementActions.fill.behavior,
		prepare(value?: string) {
			const parsed = elementActions.fill.value.safeParse(value);
			if (!parsed.success)
				throw new Error(t("commands.find.fillActionRequiresValue"));
			return (element: ElementInvocation) =>
				elementActions.fill.run(element, parsed.data);
		},
	},
	check: withoutValue(elementActions.check),
	hover: withoutValue(elementActions.hover),
	text: withoutValue(elementActions.text),
};
