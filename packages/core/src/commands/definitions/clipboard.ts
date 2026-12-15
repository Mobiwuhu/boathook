import { z } from "incur";
import { clipboardCommand } from "../clipboard.ts";
import {
	parsedPageCommand,
	parsedSessionCommand,
	sessionCommandGroup,
} from "./definition.ts";

const clipboardOptions = z.object({
	system: z.boolean().optional(),
	origin: z.string().optional(),
});

export const clipboardCommands = sessionCommandGroup(
	{
		description: "Read and write text in the clipboard",
		usage: "boathook --session NAME clipboard <read|write|copy|paste>",
	},
	{
		read: parsedSessionCommand({
			description: "Read clipboard metadata or explicitly include the text",
			keepsSnapshot: true,
			options: clipboardOptions.extend({ text: z.boolean().optional() }),
			run: ({ clipboard, withPage, input, request, signal }) => {
				const read = (target: Parameters<typeof clipboardCommand>[3]) =>
					clipboardCommand(
						clipboard,
						{ action: "read" },
						input.options,
						target,
						{ signal, json: request.json, reveal: input.options.text },
					);
				return input.options.system
					? withPage(({ target }) => read(target))
					: read(withoutDocument);
			},
		}),
		write: parsedSessionCommand({
			syntax: "delimited",
			description: "Write text to the clipboard",
			keepsSnapshot: true,
			args: z.object({ text: z.string() }),
			options: clipboardOptions,
			run: ({ clipboard, withPage, input, request, signal }) => {
				const write = (target: Parameters<typeof clipboardCommand>[3]) =>
					clipboardCommand(
						clipboard,
						{ action: "write", text: input.args.text },
						input.options,
						target,
						{ signal, json: request.json },
					);
				return input.options.system
					? withPage(({ target }) => write(target))
					: write(withoutDocument);
			},
		}),
		copy: parsedPageCommand({
			description: "Copy selected text in the current document",
			keepsSnapshot: true,
			options: clipboardOptions,
			plan: () => ({ exclusive: true }),
			run: ({ clipboard, target, input, request, signal }) =>
				clipboardCommand(clipboard, { action: "copy" }, input.options, target, {
					signal,
					json: request.json,
				}),
		}),
		paste: parsedPageCommand({
			inputUse: "keyboard",
			description:
				"Send a paste event and insert clipboard text into the focused editor",
			effect: "change",
			options: clipboardOptions,
			plan: () => ({ exclusive: true }),
			run: ({ clipboard, target, input, request, signal }) =>
				clipboardCommand(
					clipboard,
					{ action: "paste" },
					input.options,
					target,
					{ signal, json: request.json },
				),
		}),
	},
);

function withoutDocument(): never {
	throw new Error("Clipboard operation requires a document.");
}
