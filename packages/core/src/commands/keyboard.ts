import { setTimeout as sleep } from "node:timers/promises";
import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import type { ElementHandle, Locator, Page } from "playwright";
import { jsonResponse, type Response } from "../ipc/result.ts";
import { browserTimeout } from "../runtime/timeout.ts";

type Budget = { deadline?: number; signal?: AbortSignal };
type ReplyOptions = Budget & { json?: boolean };

function remaining({ deadline, signal }: Budget, pause = 0) {
	signal?.throwIfAborted();
	if (deadline !== undefined && deadline - performance.now() <= pause)
		throw new Error(
			t("commands.keyboard.insufficientKeyboardCommandTimeRemaining"),
		);
	return browserTimeout(deadline);
}

function isFocused(node: Node) {
	const root = node.getRootNode();
	return (
		(root instanceof Document || root instanceof ShadowRoot) &&
		root.activeElement === node &&
		node.ownerDocument?.hasFocus()
	);
}

export async function handleFocus(
	locator: Locator,
	target: string,
	options: ReplyOptions,
): Promise<Response> {
	const result = await locator.evaluate(
		(node) => {
			const el = node instanceof HTMLLabelElement ? node.control : node;
			if (!(el instanceof HTMLElement || el instanceof SVGElement)) return null;
			el.focus();
			const root = el.getRootNode();
			if (
				!(root instanceof Document || root instanceof ShadowRoot) ||
				root.activeElement !== el ||
				!el.ownerDocument.hasFocus()
			)
				return null;
			return {
				tag: el.localName,
				id: el.id || null,
				url: el.ownerDocument.URL,
			};
		},
		undefined,
		{ timeout: remaining(options) },
	);
	if (!result)
		return {
			ok: false,
			code: "not_focusable",
			error: t("commands.keyboard.targetDidNotReceiveKeyboardFocus"),
		};
	return options.json
		? jsonResponse({ focused: target, element: result })
		: {
				ok: true,
				data: t("commands.keyboard.focused", {
					target: result.id ? `#${result.id}` : `<${result.tag}>`,
				}),
			};
}

async function typeKeys(
	page: Page,
	text: string,
	budget: Budget,
	delay = 0,
	field?: ElementHandle<Node>,
) {
	let first = true;
	for (const character of text.replace(/\r\n/g, "\n")) {
		remaining(budget, first ? 0 : delay);
		if (!first && delay)
			await sleep(delay, undefined, { signal: budget.signal });
		first = false;
		if (field && !(await field.evaluate(isFocused)))
			throw new CommandError(
				"focus_changed",
				t("commands.keyboard.typingStoppedBecauseTargetLostKeyboard"),
			);
		remaining(budget);
		if (character === "\n" || character === "\r")
			await page.keyboard.press("Enter");
		else if (character === "\t") await page.keyboard.press("Tab");
		else await page.keyboard.type(character);
	}
}

export async function handleKeyboard(
	page: Page,
	method: "type" | "inserttext",
	text: string,
	options: ReplyOptions,
): Promise<Response> {
	remaining(options);
	if (method === "type") await typeKeys(page, text, options);
	else if (text.length) await page.keyboard.insertText(text);
	return options.json
		? jsonResponse({ requestedLength: text.length })
		: {
				ok: true,
				data:
					method === "type"
						? t("commands.keyboard.typed")
						: t("commands.keyboard.insertedText"),
			};
}

export async function handleType(
	page: Page,
	locator: Locator,
	text: string,
	options: ReplyOptions & { delay: number; clear?: boolean },
): Promise<Response> {
	const { clear, delay } = options;
	remaining(options, Math.max(0, Array.from(text).length - 1) * delay);
	const original = await locator.elementHandle({ timeout: remaining(options) });
	if (!original)
		return { ok: false, error: t("commands.keyboard.textControlNotFound") };
	let field: ElementHandle<Node> | undefined;
	try {
		field = await original.evaluateHandle((node): Element => {
			if (node instanceof HTMLLabelElement) return node.control ?? node;
			if (node instanceof HTMLElement && node.isContentEditable)
				return node.closest("[contenteditable]") ?? node;
			return node;
		});
		const info = await field.evaluate((node) => {
			if (!(node instanceof HTMLElement)) return null;
			const input = node instanceof HTMLInputElement;
			const native = input || node instanceof HTMLTextAreaElement;
			if (
				input &&
				![
					"email",
					"number",
					"password",
					"search",
					"tel",
					"text",
					"url",
				].includes(node.type)
			)
				return null;
			if (!native && !node.isContentEditable) return null;
			return {
				readOnly:
					(native && node.readOnly) ||
					node.getAttribute("aria-readonly") === "true",
				length: native ? node.value.length : node.innerText.length,
			};
		});
		if (!info)
			throw new CommandError(
				"not_editable",
				t("commands.keyboard.targetCannotReceiveText"),
			);
		if (await field.isDisabled())
			throw new CommandError("disabled", t("commands.keyboard.targetDisabled"));
		if (clear && info.readOnly)
			throw new CommandError(
				"read_only",
				t("commands.keyboard.targetReadOnlyAndCannotBe"),
			);
		remaining(options, Math.max(0, Array.from(text).length - 1) * delay);
		await field.focus();
		if (!(await field.evaluate(isFocused)))
			throw new CommandError(
				"not_focusable",
				t("commands.keyboard.textControlDidNotReceiveKeyboard"),
			);
		if (clear) {
			try {
				await field.fill("", { timeout: remaining(options) });
			} catch {
				throw new CommandError(
					"not_editable",
					t("commands.keyboard.textControlCouldNotBeCleared"),
				);
			}
		} else if (text.length && info.length) {
			const movedCaret = await field.evaluate((node) => {
				if (
					node instanceof HTMLInputElement ||
					node instanceof HTMLTextAreaElement
				) {
					if (node.selectionStart === null) return false;
					node.setSelectionRange(node.value.length, node.value.length);
				} else if (node instanceof HTMLElement) {
					const selection = node.ownerDocument.getSelection();
					selection?.selectAllChildren(node);
					selection?.collapseToEnd();
				}
				return true;
			});
			if (!movedCaret && (await field.evaluate(isFocused))) {
				remaining(options);
				await page.keyboard.press("End");
			}
		}
		await typeKeys(page, text, options, delay, field);
		const actual = await field
			.evaluate((node, value) => {
				if (!(node instanceof HTMLElement) || !node.isConnected) return null;
				const input =
					node instanceof HTMLInputElement ||
					node instanceof HTMLTextAreaElement;
				const actual = input ? node.value : node.innerText;
				return { length: actual.length, endsWith: actual.endsWith(value) };
			}, text)
			.catch(() => null);
		const warning = !actual
			? "value_unverified"
			: !actual.endsWith ||
					actual.length !== (clear ? 0 : info.length) + text.length
				? "value_changed"
				: undefined;
		const result = {
			requestedLength: text.length,
			actualLength: actual?.length ?? null,
			...(warning && { warning }),
		};
		return options.json
			? jsonResponse(result)
			: {
					ok: true,
					data: warning
						? t("commands.keyboard.typedWarning", { warning })
						: t("commands.keyboard.typed"),
				};
	} finally {
		await Promise.all([
			original.dispose().catch(() => {}),
			field?.dispose().catch(() => {}),
		]);
	}
}

export async function handleCheck(
	locator: Locator,
	checked: boolean,
	options: ReplyOptions,
): Promise<Response> {
	const field = await locator.elementHandle({
		signal: options.signal,
		timeout: remaining(options),
	});
	if (!field)
		return { ok: false, error: t("commands.keyboard.controlNotFound") };
	try {
		const changed = (await field.isChecked()) !== checked;
		if (changed) {
			if (await field.isDisabled())
				throw new CommandError(
					"disabled",
					t("commands.keyboard.targetDisabled"),
				);
			await field.setChecked(checked, {
				signal: options.signal,
				timeout: remaining(options),
			});
		}
		return options.json
			? jsonResponse({ checked, changed })
			: {
					ok: true,
					data: checked
						? changed
							? t("commands.keyboard.checked")
							: t("commands.keyboard.alreadyChecked")
						: changed
							? t("commands.keyboard.unchecked")
							: t("commands.keyboard.alreadyUnchecked"),
				};
	} finally {
		await field.dispose().catch(() => {});
	}
}
