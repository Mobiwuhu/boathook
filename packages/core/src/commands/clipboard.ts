import type { DocumentRoot } from "../browser/tabs.ts";
import { jsonResponse, type Response } from "../ipc/result.ts";

export type SessionClipboard = { text?: string };
export type ClipboardScope = { system?: boolean; origin?: string };
type Operation =
	| { action: "read" | "copy" }
	| { action: "write"; text: string }
	| { action: "paste"; text?: string };

export async function clipboardCommand(
	clipboard: SessionClipboard,
	operation: Operation,
	scope: ClipboardScope,
	getDocument: () => DocumentRoot,
	options: { json?: boolean; reveal?: boolean; signal?: AbortSignal },
): Promise<Response> {
	const { system, origin } = scope;
	let expectedOrigin: string | undefined;
	if (system) {
		const url = origin === undefined ? null : URL.parse(origin);
		if (
			!url ||
			!["http:", "https:"].includes(url.protocol) ||
			url.href !== `${url.origin}/`
		) {
			return {
				ok: false,
				error:
					"Provide --origin with the selected document’s HTTP(S) origin when using --system.",
			};
		}
		expectedOrigin = url.origin;
	} else if (origin !== undefined) {
		return { ok: false, error: "--origin requires --system." };
	}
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
						? "Clipboard has no text."
						: `Clipboard contains ${text.length} characters. Use --text to read them.`,
				);
	const written = (text: string) =>
		respond(
			{ length: text.length },
			`Stored ${text.length} characters in the ${source} clipboard.`,
		);
	if (!system && operation.action === "read") return read(clipboard.text);
	if (!system && operation.action === "write") {
		clipboard.text = operation.text;
		return written(operation.text);
	}
	if (!system && operation.action === "paste") {
		if (clipboard.text === undefined)
			return { ok: false, error: "Session clipboard has no text." };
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
						error:
							"--origin must match the selected document’s HTTP(S) origin.",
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
					return { error: "Cannot copy a password field." } as const;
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
							error:
								"Focus a writable text field or editable element before pasting.",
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
								error:
									"Chrome has not granted clipboard access to this document.",
							} as const;
						}
					} catch {
						return {
							error: "This document cannot access the system clipboard.",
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
								error:
									"The focused element changed while accessing the clipboard.",
							} as const;
						const text =
							active instanceof HTMLInputElement ||
							active instanceof HTMLTextAreaElement
								? active.value.slice(
										active.selectionStart ?? 0,
										active.selectionEnd ?? 0,
									)
								: (window.getSelection()?.toString() ?? "");
						if (!text.length) return { error: "No text is selected." } as const;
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
								error:
									"The focused element changed while accessing the clipboard.",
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
									error:
										"Chrome could not insert the clipboard text into the focused element.",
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
		if (result.error) return { ok: false, error: result.error };
		switch (result.kind) {
			case "read":
				return read(result.text);
			case "copied":
				clipboard.text = result.text;
				return written(result.text);
			case "written":
				return respond(
					{ length: result.length },
					`Stored ${result.length} characters in the system clipboard.`,
				);
			case "pasted":
				return respond(
					{ length: result.length, handledByPage: result.handled },
					result.handled
						? "The page handled the paste event."
						: `Pasted ${result.length} characters.`,
				);
		}
	} catch {
		return {
			ok: false,
			error: `Unable to ${operation.action} using the ${source} clipboard.`,
		};
	}
}
