import { t } from "@boathook/i18n";
import type { DocumentRoot } from "../browser/tabs.ts";
import { jsonResponse, type Response } from "../ipc/result.ts";
import { httpOrigin } from "./web-origin.ts";

export type SessionClipboard = { text?: string };
type Operation =
	| { action: "read" | "copy" }
	| { action: "write"; text: string }
	| { action: "paste"; text?: string };

export function prepareClipboardOrigin({
	system,
	origin,
}: {
	system?: boolean;
	origin?: string;
}) {
	if (!system) {
		if (origin !== undefined)
			throw new Error(t("commands.clipboard.originRequiresSystem"));
		return undefined;
	}
	const url = origin === undefined ? undefined : httpOrigin(origin);
	if (!url)
		throw new Error(t("commands.clipboard.provideOriginSelectedDocumentSHttp"));
	return url.origin;
}

export async function clipboardCommand(
	clipboard: SessionClipboard,
	operation: Operation,
	expectedOrigin: string | undefined,
	getDocument: () => DocumentRoot,
	options: { json?: boolean; reveal?: boolean; signal?: AbortSignal },
): Promise<Response> {
	const system = expectedOrigin !== undefined;
	const source = system ? "system" : "session";
	const respond = (data: object, message: string) =>
		options.json
			? jsonResponse({ source, ...data })
			: { ok: true as const, data: message };
	const read = (text?: string) =>
		options.reveal && text !== undefined
			? respond({ text }, text)
			: respond(
					{ hasText: text !== undefined, length: text?.length ?? 0 },
					text === undefined
						? t("commands.clipboard.clipboardHasNoText")
						: t("commands.clipboard.clipboardContainsCharactersUseTextRead", {
								length: text.length,
							}),
				);
	const written = (text: string) =>
		respond(
			{ length: text.length },
			t("commands.clipboard.storedCharactersInClipboard", {
				length: text.length,
				source,
			}),
		);
	if (!system && operation.action === "read") return read(clipboard.text);
	if (!system && operation.action === "write") {
		clipboard.text = operation.text;
		return written(operation.text);
	}
	if (!system && operation.action === "paste") {
		if (clipboard.text === undefined)
			return {
				ok: false,
				error: t("commands.clipboard.sessionClipboardHasNoText"),
			};
		operation = { action: "paste", text: clipboard.text };
	}
	try {
		const result = await getDocument().evaluate(
			async ({ operation, expectedOrigin }) => {
				const useSystem = expectedOrigin !== undefined;
				if (
					useSystem &&
					(location.origin !== expectedOrigin ||
						!["http:", "https:"].includes(location.protocol))
				) {
					return {
						code: "wrongOrigin",
					} as const;
				}
				const focusedElement = () => {
					let focused = document.activeElement;
					while (focused?.shadowRoot?.activeElement)
						focused = focused.shadowRoot.activeElement;
					return focused;
				};
				const active = focusedElement();
				if (
					operation.action === "copy" &&
					active instanceof HTMLInputElement &&
					active.type === "password"
				) {
					return { code: "passwordField" } as const;
				}
				if (operation.action === "paste") {
					const editor =
						active instanceof HTMLTextAreaElement ||
						(active instanceof HTMLInputElement &&
							active.selectionStart !== null)
							? !active.readOnly && !active.disabled
							: active instanceof HTMLElement && active.isContentEditable;
					if (!editor || !active)
						return {
							code: "editorRequired",
						} as const;
				}
				if (useSystem) {
					const permission =
						operation.action === "read" || operation.action === "paste"
							? "clipboard-read"
							: "clipboard-write";
					try {
						if (
							(
								await navigator.permissions.query({
									name: permission as PermissionName,
								})
							).state !== "granted"
						) {
							return {
								code: "permissionRequired",
							} as const;
						}
					} catch {
						return {
							code: "accessUnavailable",
						} as const;
					}
				}
				switch (operation.action) {
					case "read":
						return {
							kind: "read",
							text: await navigator.clipboard.readText(),
						} as const;
					case "write":
						await navigator.clipboard.writeText(operation.text);
						return { kind: "written", length: operation.text.length } as const;
					case "copy": {
						if (focusedElement() !== active)
							return {
								code: "focusChanged",
							} as const;
						const text =
							active instanceof HTMLInputElement ||
							active instanceof HTMLTextAreaElement
								? active.value.slice(
										active.selectionStart ?? 0,
										active.selectionEnd ?? 0,
									)
								: (window.getSelection()?.toString() ?? "");
						if (!text.length) return { code: "noSelection" } as const;
						if (useSystem) {
							await navigator.clipboard.writeText(text);
							return { kind: "written", length: text.length } as const;
						}
						return { kind: "copied", text } as const;
					}
					case "paste": {
						const text = useSystem
							? await navigator.clipboard.readText()
							: (operation.text ?? "");
						if (focusedElement() !== active)
							return {
								code: "focusChanged",
							} as const;
						const clipboardData = new DataTransfer();
						clipboardData.setData("text/plain", text);
						const event = new ClipboardEvent("paste", {
							clipboardData,
							bubbles: true,
							cancelable: true,
							composed: true,
						});
						const handled = !active?.dispatchEvent(event);
						if (!handled && text.length) {
							if (
								focusedElement() !== active ||
								!document.execCommand("insertText", false, text)
							) {
								return {
									code: "insertFailed",
								} as const;
							}
						}
						return { kind: "pasted", length: text.length, handled } as const;
					}
				}
			},
			{ operation, expectedOrigin },
		);
		options.signal?.throwIfAborted();
		if (result.code)
			return { ok: false, error: t(`commands.clipboard.${result.code}`) };
		switch (result.kind) {
			case "read":
				return read(result.text);
			case "copied":
				clipboard.text = result.text;
				return written(result.text);
			case "written":
				return respond(
					{ length: result.length },
					t("commands.clipboard.storedCharactersInSystemClipboard", {
						length: result.length,
					}),
				);
			case "pasted":
				return respond(
					{ length: result.length, handledByPage: result.handled },
					result.handled
						? t("commands.clipboard.pageHandledPasteEvent")
						: t("commands.clipboard.pastedCharacters", {
								length: result.length,
							}),
				);
		}
	} catch {
		return {
			ok: false,
			error: t("commands.clipboard.unableUsingClipboard", {
				action: operation.action,
				source,
			}),
		};
	}
}
