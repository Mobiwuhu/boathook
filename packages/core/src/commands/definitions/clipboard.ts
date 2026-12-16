import { z } from "incur";
import { clipboardCommand, prepareClipboardOrigin } from "../clipboard.ts";
import {
	commandGroup,
	inputAction,
	parsedPageCommand,
	parsedSessionCommand,
	readPage,
} from "./definition.ts";

const clipboardOptions = z.object({
	system: z.boolean().optional(),
	origin: z.string().optional(),
});

export const clipboardCommands = commandGroup(
	{
		description: "Read and write text in the clipboard",
		usage: "boathook --session NAME clipboard <read|write|copy|paste>",
	},
	{
		read: parsedSessionCommand({
			description: "Read clipboard metadata or explicitly include the text",
			keepsSnapshot: true,
			options: clipboardOptions.extend({ text: z.boolean().optional() }),
			plan: ({ options }) => {
				const origin = prepareClipboardOrigin(options);
				return {
					run: ({ clipboard, withPage, request, signal }) => {
						const read = (target: Parameters<typeof clipboardCommand>[3]) =>
							clipboardCommand(clipboard, { action: "read" }, origin, target, {
								signal,
								json: request.json,
								reveal: options.text,
							});
						return origin === undefined
							? read(withoutDocument)
							: withPage(({ target }) => read(target));
					},
				};
			},
		}),
		write: parsedSessionCommand({
			syntax: "delimited",
			description: "Write text to the clipboard",
			keepsSnapshot: true,
			args: z.object({ text: z.string() }),
			options: clipboardOptions,
			plan: ({ args, options }) => {
				const origin = prepareClipboardOrigin(options);
				return {
					run: ({ clipboard, withPage, request, signal }) => {
						const write = (target: Parameters<typeof clipboardCommand>[3]) =>
							clipboardCommand(
								clipboard,
								{ action: "write", text: args.text },
								origin,
								target,
								{
									signal,
									json: request.json,
								},
							);
						return origin === undefined
							? write(withoutDocument)
							: withPage(({ target }) => write(target));
					},
				};
			},
		}),
		copy: parsedPageCommand({
			behavior: readPage,
			description: "Copy selected text in the current document",
			options: clipboardOptions,
			plan: ({ options }) => {
				const origin = prepareClipboardOrigin(options);
				return {
					exclusive: true,
					run: ({ clipboard, target, request, signal }) =>
						clipboardCommand(clipboard, { action: "copy" }, origin, target, {
							signal,
							json: request.json,
						}),
				};
			},
		}),
		paste: parsedPageCommand({
			behavior: inputAction("keyboard"),
			description:
				"Send a paste event and insert clipboard text into the focused editor",
			options: clipboardOptions,
			plan: ({ options }) => {
				const origin = prepareClipboardOrigin(options);
				return {
					exclusive: true,
					run: ({ clipboard, target, request, signal }) =>
						clipboardCommand(clipboard, { action: "paste" }, origin, target, {
							signal,
							json: request.json,
						}),
				};
			},
		}),
	},
);

function withoutDocument(): never {
	throw new Error("Clipboard operation requires a document.");
}
