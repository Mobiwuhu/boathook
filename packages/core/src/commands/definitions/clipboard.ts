import { t } from "@boathook/i18n";
import { z } from "zod";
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
		description: t("help.clipboard.readAndWriteTextInClipboard"),
		usage: t("help.clipboard.sessionNameClipboardReadWriteCopy"),
	},
	{
		read: parsedSessionCommand({
			target: { field: "system", present: "page", absent: "inventory" },
			description: t("help.clipboard.readClipboardMetadataOrExplicitlyInclude"),
			keepsSnapshot: true,
			options: clipboardOptions.extend({ text: z.boolean().optional() }),
			plan: ({ options }) => {
				const origin = prepareClipboardOrigin(options);
				return {
					annotate: origin !== undefined,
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
			target: { field: "system", present: "page", absent: "session" },
			annotate: true,
			syntax: "delimited",
			description: t("help.clipboard.writeTextClipboard"),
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
			access: "exclusive",
			behavior: readPage,
			description: t("help.clipboard.copySelectedTextInCurrentDocument"),
			options: clipboardOptions,
			plan: ({ options }) => {
				const origin = prepareClipboardOrigin(options);
				return {
					run: ({ clipboard, target, request, signal }) =>
						clipboardCommand(clipboard, { action: "copy" }, origin, target, {
							signal,
							json: request.json,
						}),
				};
			},
		}),
		paste: parsedPageCommand({
			access: "exclusive",
			behavior: inputAction("keyboard"),
			description: t("help.clipboard.sendPasteEventAndInsertClipboard"),
			options: clipboardOptions,
			plan: ({ options }) => {
				const origin = prepareClipboardOrigin(options);
				return {
					run: ({ clipboard, target, request, signal }) =>
						clipboardCommand(clipboard, { action: "paste" }, origin, target, {
							signal,
							get json() {
								return request.json;
							},
						}),
				};
			},
		}),
	},
);

function withoutDocument(): never {
	throw new Error(t("help.clipboard.clipboardOperationRequiresDocument"));
}
