import { type ElementInvocation, elementActions } from "./locator-actions.ts";

export const findActions = {
	click: {
		behavior: elementActions.click.behavior,
		run: (element: ElementInvocation) => elementActions.click.run(element),
	},
	fill: elementActions.fill,
	check: elementActions.check,
	hover: {
		behavior: elementActions.hover.behavior,
		run: (element: ElementInvocation) => elementActions.hover.run(element),
	},
	text: elementActions.text,
};
