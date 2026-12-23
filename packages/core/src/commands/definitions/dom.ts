import { t } from "@boathook/i18n";
import { z } from "incur";
import { singleElement } from "../../browser/refs.ts";
import {
	type ElementProperty,
	readBox,
	readField,
	readProperty,
	readStyles,
} from "../dom-read.ts";
import { commandGroup, parsedPageCommand, readDocument } from "./definition.ts";

const selector = z.object({ selector: z.string().trim().min(1) });

function read(description: string, key: ElementProperty) {
	return parsedPageCommand({
		behavior: readDocument,
		description,
		args: selector,
		async run({ target, request, input, executionDeadline }) {
			return readProperty(
				await singleElement(target(), input.args.selector),
				key,
				!!request.json,
				executionDeadline,
			);
		},
	});
}

export const domCommands = {
	get: commandGroup(
		{
			description: t("help.dom.readSingleElementInSelectedDocument"),
			usage: t("help.dom.sessionNameGetValueBoxStyles"),
		},
		{
			value: parsedPageCommand({
				behavior: readDocument,
				description: t("help.dom.readLiveControlValueSensitiveFields"),
				args: selector,
				run: async ({ target, request, input }) =>
					readField(
						await singleElement(target(), input.args.selector),
						request.json,
					),
			}),
			box: parsedPageCommand({
				behavior: readDocument,
				description: t("help.dom.readElementRectangleInMainViewport"),
				args: selector,
				run: async ({ page, target, input }) =>
					readBox(page, await singleElement(target(), input.args.selector)),
			}),
			styles: parsedPageCommand({
				behavior: readDocument,
				description: t("help.dom.readComputedCssPropertiesIncludingCustom"),
				syntax: "delimited",
				args: selector.extend({
					property: z.string().trim().min(1).optional().meta({ literal: true }),
				}),
				run: async ({ target, input }) =>
					readStyles(
						await singleElement(target(), input.args.selector),
						input.args.property,
					),
			}),
		},
	),
	is: commandGroup(
		{
			description: t("help.dom.querySingleElementSStateWithout"),
			usage: t("help.dom.sessionNameVisibleEnabledCheckedSelector"),
		},
		{
			visible: read(t("help.dom.checkWhetherElementVisible"), "visible"),
			enabled: read(t("help.dom.checkWhetherElementEnabled"), "enabled"),
			checked: read(t("help.dom.checkCheckboxOrRadioButton"), "checked"),
		},
	),
};
