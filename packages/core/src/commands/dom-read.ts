import { CommandError } from "@boathook/plugin-sdk";
import type { Locator, Page } from "playwright";
import { resolveLocator } from "../browser/refs.ts";
import type { DocumentRoot } from "../browser/tabs.ts";
import { jsonResponse, type Response } from "../ipc/result.ts";

import { browserTimeout } from "../runtime/timeout.ts";

const properties = {
	text: (locator: Locator, timeout: number) => locator.innerText({ timeout }),
	html: (locator: Locator, timeout: number) => locator.innerHTML({ timeout }),
	visible: (locator: Locator) => locator.isVisible(),
	enabled: (locator: Locator, timeout: number) =>
		locator.isEnabled({ timeout }),
	checked: (locator: Locator, timeout: number) =>
		locator.isChecked({ timeout }),
};
export type ElementProperty = keyof typeof properties;

export async function readProperty(
	locator: Locator,
	key: ElementProperty,
	json: boolean,
	deadline?: number,
): Promise<Response> {
	const value = await properties[key](locator, browserTimeout(deadline));
	return json
		? jsonResponse({ [key]: value })
		: { ok: true, data: String(value) };
}

export async function singleElement(
	root: DocumentRoot,
	selector: string,
): Promise<Locator> {
	const match = resolveLocator(root, selector);
	if ("error" in match) throw new CommandError("STALE_REF", match.error, 2);
	const count = await match.locator.count();
	if (count !== 1) {
		if (selector.startsWith("@"))
			throw new CommandError(
				"STALE_REF",
				"The original node is gone. Run snapshot again.",
				2,
			);
		if (!count)
			throw new CommandError(
				"ELEMENT_NOT_FOUND",
				"No element matches the selector.",
				2,
			);
		throw new CommandError(
			"AMBIGUOUS_TARGET",
			`Matched ${count} elements. Use a unique selector or snapshot ref.`,
			2,
		);
	}
	return match.locator;
}

type Field =
	| { kind: "value" }
	| { kind: "preview"; limit: number }
	| { kind: "attribute"; name: string }
	| { kind: "attributes" };

// The callback runs in the document. Keep sensitive values out of the driver
// even when listing every attribute or extracting a collection.
export function readFields(locator: Locator, field: Field) {
	return locator.evaluateAll(
		(elements, field) =>
			elements.map((el) => {
				const control =
					el instanceof HTMLInputElement ||
					el instanceof HTMLTextAreaElement ||
					el instanceof HTMLSelectElement;
				const editable = el instanceof HTMLElement && el.isContentEditable;
				if (field.kind === "preview" && !control && !editable) return null;
				const privateField = () => {
					if (control && ["password", "hidden", "file"].includes(el.type))
						return true;
					const tree = el.getRootNode();
					const ids =
						el.getAttribute("aria-labelledby")?.trim().split(/\s+/) ?? [];
					const labelledBy =
						tree instanceof Document || tree instanceof ShadowRoot
							? ids.map((id) => tree.getElementById(id)?.textContent)
							: [];
					const labels = control
						? Array.from(el.labels ?? [], (label) => label.textContent)
						: [];
					const attributes = [
						"id",
						"name",
						"autocomplete",
						"aria-label",
						"placeholder",
					].map((name) => el.getAttribute(name));
					return /password|secret|token|credential|\botp\b|one[- ]time|cc-|card.?number|credit.?card|cvv|cvc|\bpin\b|authorization|session.?id|api.?key|security.?code|密码|验证码|信用卡号/i.test(
						[...attributes, ...labels, ...labelledBy].join(" "),
					);
				};
				const sensitive = (control || editable) && privateField();
				if (field.kind === "preview") {
					if (sensitive) return null;
					const value = control
						? el.value
						: el instanceof HTMLElement
							? el.innerText
							: "";
					return { value: value.slice(0, field.limit) };
				}
				if (field.kind === "attributes") {
					return {
						value: Array.from(
							el.attributes,
							({ name, value }) =>
								`${name}=${sensitive && name.toLowerCase() === "value" ? "[redacted]" : value}`,
						).join("\n"),
					};
				}
				if (field.kind === "attribute") {
					const value = el.getAttribute(field.name);
					if (
						!sensitive ||
						field.name.toLowerCase() !== "value" ||
						value === null
					)
						return { value };
				} else if (!control) return null;
				else if (!sensitive) return { value: el.value };
				return { value: null, redacted: true };
			}),
		field,
	);
}

export async function readField(
	locator: Locator,
	json = false,
	attribute?: string,
): Promise<Response> {
	const values = await readFields(
		locator,
		attribute === undefined
			? { kind: "value" }
			: { kind: "attribute", name: attribute },
	);
	if (values.length !== 1)
		return { ok: false, error: "The target changed while reading the field." };
	const result = values[0];
	if (!result)
		return {
			ok: false,
			error: "Expected an input, textarea or select element.",
		};
	return json
		? jsonResponse(result)
		: {
				ok: true,
				data: result.redacted ? "[redacted]" : (result.value ?? "null"),
			};
}

export async function readBox(page: Page, locator: Locator): Promise<Response> {
	const element = await locator.elementHandle({ timeout: 1500 });
	if (!element) return { ok: false, error: "Element is no longer attached." };
	try {
		const box = await element.boundingBox();
		if (!box) return { ok: false, error: "Element has no visible box." };
		const owner = await element.ownerFrame();
		const frame = owner ? page.frames().indexOf(owner) : -1;
		if (frame < 0) return { ok: false, error: "Element frame is detached." };
		return jsonResponse({
			...box,
			frame,
			space: "main-viewport",
			unit: "css-px",
			dpr: await page.evaluate(() => devicePixelRatio),
		});
	} finally {
		await element.dispose().catch(() => {});
	}
}

export async function readStyles(
	locator: Locator,
	property?: string,
): Promise<Response> {
	const styles = await locator.evaluate((el, key) => {
		const style = getComputedStyle(el);
		return Object.fromEntries(
			(key ? [key] : Array.from(style)).map((name) => [
				name,
				style.getPropertyValue(name),
			]),
		);
	}, property);
	return jsonResponse({ styles });
}

export async function highlight(locator: Locator): Promise<Response> {
	// Web Animations adds no DOM nodes and automatically restores the original style.
	await locator.evaluate((el) => {
		el.animate(
			[
				{ outline: "3px solid #e23d28", outlineOffset: "2px" },
				{ outline: "3px solid #e23d28", outlineOffset: "2px" },
			],
			{ duration: 2000 },
		);
	});
	return { ok: true, data: "Highlighted for 2s" };
}
