import { z } from "incur";
import { singleElement } from "../../browser/refs.ts";
import {
	type ElementProperty,
	readBox,
	readField,
	readProperty,
	readStyles,
} from "../dom-read.ts";
import { commandGroup, parsedPageCommand, readPage } from "./definition.ts";

const selector = z.object({ selector: z.string().trim().min(1) });

function read(description: string, key: ElementProperty) {
	return parsedPageCommand({
		behavior: readPage,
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
			description: "Read a single element in the selected document",
			usage: `boathook --session NAME get <value|box|styles> <selector|@ref>

Use text, html and attr for content, element-count for counts, and extract select for collections.`,
		},
		{
			value: parsedPageCommand({
				behavior: readPage,
				description:
					"Read the live control value. Sensitive fields are redacted.",
				args: selector,
				run: async ({ target, request, input }) =>
					readField(
						await singleElement(target(), input.args.selector),
						request.json,
					),
			}),
			box: parsedPageCommand({
				behavior: readPage,
				description:
					"Read the element rectangle in main viewport CSS pixels, its frame and DPR",
				args: selector,
				run: async ({ page, target, input }) =>
					readBox(page, await singleElement(target(), input.args.selector)),
			}),
			styles: parsedPageCommand({
				behavior: readPage,
				description:
					"Read computed CSS properties, including a custom property such as --accent",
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
			description:
				"Query a single element's state without asserting or changing it",
			usage:
				"boathook --session NAME is <visible|enabled|checked> <selector|@ref>",
		},
		{
			visible: read("Check whether the element is visible", "visible"),
			enabled: read("Check whether the element is enabled", "enabled"),
			checked: read("Check a checkbox or radio button", "checked"),
		},
	),
};
