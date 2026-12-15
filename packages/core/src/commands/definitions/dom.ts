import { z } from "incur";
import type { Locator } from "playwright";
import { jsonResponse } from "../../ipc/result.ts";
import {
	highlight,
	readBox,
	readField,
	readStyles,
	singleElement,
} from "../dom-read.ts";
import { parsedPageCommand, sessionCommandGroup } from "./definition.ts";

const selector = z.object({ selector: z.string().trim().min(1) });

function read(
	description: string,
	key: string,
	read: (locator: Locator) => Promise<string | boolean>,
) {
	return parsedPageCommand({
		description,
		content: {
			source: "document",
			mediaType: key === "html" ? "text/html" : "text/plain",
		},
		keepsSnapshot: true,
		args: selector,
		async run({ target, request, input }) {
			const value = await read(
				await singleElement(target(), input.args.selector),
			);
			return request.json
				? jsonResponse({ [key]: value })
				: { ok: true, data: String(value) };
		},
	});
}

export const domCommands = {
	get: sessionCommandGroup(
		{
			description: "Read a single element in the selected document",
			usage: `boathook --session NAME get <text|html|value|box|styles> <selector|@ref>
boathook --session NAME get attr <selector|@ref> <name>

Use element-count for counts, extract select for collections, and html for outer HTML.`,
		},
		{
			text: read("Read rendered element text", "text", (locator) =>
				locator.innerText(),
			),
			html: read("Read the element's inner HTML", "html", (locator) =>
				locator.innerHTML(),
			),
			value: parsedPageCommand({
				content: { source: "document", mediaType: "text/plain" },
				description:
					"Read the live control value. Sensitive fields are redacted.",
				keepsSnapshot: true,
				args: selector,
				run: async ({ target, request, input }) =>
					readField(
						await singleElement(target(), input.args.selector),
						request.json,
					),
			}),
			attr: parsedPageCommand({
				content: { source: "document", mediaType: "text/plain" },
				description:
					"Read one DOM attribute. A missing attribute returns null.",
				keepsSnapshot: true,
				args: selector.extend({ name: z.string().trim().min(1) }),
				run: async ({ target, request, input }) =>
					readField(
						await singleElement(target(), input.args.selector),
						request.json,
						input.args.name,
					),
			}),
			box: parsedPageCommand({
				content: { source: "document" },
				description:
					"Read the element rectangle in main viewport CSS pixels, its frame and DPR",
				keepsSnapshot: true,
				args: selector,
				run: async ({ page, target, input }) =>
					readBox(page, await singleElement(target(), input.args.selector)),
			}),
			styles: parsedPageCommand({
				content: { source: "document" },
				description:
					"Read computed CSS properties, optionally limited to one property",
				keepsSnapshot: true,
				args: selector.extend({
					property: z.string().trim().min(1).optional(),
				}),
				run: async ({ target, input }) =>
					readStyles(
						await singleElement(target(), input.args.selector),
						input.args.property,
					),
			}),
		},
	),
	is: sessionCommandGroup(
		{
			description:
				"Query a single element's state without asserting or changing it",
			usage:
				"boathook --session NAME is <visible|enabled|checked> <selector|@ref>",
		},
		{
			visible: read(
				"Check whether the element is visible",
				"visible",
				(locator) => locator.isVisible(),
			),
			enabled: read(
				"Check whether the element is enabled",
				"enabled",
				(locator) => locator.isEnabled(),
			),
			checked: read("Check a checkbox or radio button", "checked", (locator) =>
				locator.isChecked(),
			),
		},
	),
	highlight: parsedPageCommand({
		description:
			"Outline a single element for two seconds without intercepting clicks",
		args: selector,
		keepsSnapshot: true,
		run: async ({ target, input }) =>
			highlight(await singleElement(target(), input.args.selector)),
	}),
};
