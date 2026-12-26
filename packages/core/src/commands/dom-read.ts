import { t } from "@boathook/i18n";
import type { Locator, Page } from "playwright";
import { driverOptions } from "../browser/driver.ts";
import { jsonResponse, type Response } from "../ipc/result.ts";
import { textResult } from "./text.ts";

const properties = {
	text: async (locator: Locator) => locator.innerText(driverOptions()),
	visible: (locator: Locator) => locator.isVisible(),
	enabled: (locator: Locator) => locator.isEnabled(driverOptions()),
	checked: (locator: Locator) => locator.isChecked(driverOptions()),
};
export type ElementProperty = keyof typeof properties;

export async function readProperty(
	locator: Locator,
	key: ElementProperty,
	json: boolean,
): Promise<Response> {
	const value = await properties[key](locator);
	if (typeof value === "string") return textResult(value, json);
	return json
		? jsonResponse({ [key]: value })
		: { ok: true, data: String(value) };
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
						attributes: Array.from(
							el.attributes,
							({ name, value }) =>
								[
									name,
									sensitive && name.toLowerCase() === "value" ? null : value,
								] as const,
						),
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
		return {
			ok: false,
			error: t("commands.domRead.targetChangedWhileReadingField"),
		};
	const result = values[0];
	if (!result)
		return {
			ok: false,
			error: t("commands.domRead.expectedAnInputTextareaOrSelect"),
		};
	return json
		? jsonResponse(result)
		: {
				ok: true,
				data: result.redacted
					? t("commands.domRead.redacted")
					: String(result.value ?? null),
			};
}

export async function readBox(page: Page, locator: Locator): Promise<Response> {
	const element = await locator.elementHandle(driverOptions());
	if (!element)
		return { ok: false, error: t("commands.domRead.elementNoLongerAttached") };
	try {
		const box = await element.boundingBox();
		if (!box)
			return { ok: false, error: t("commands.domRead.elementHasNoVisibleBox") };
		const owner = await element.ownerFrame();
		const frame = owner ? page.frames().indexOf(owner) : -1;
		if (frame < 0)
			return { ok: false, error: t("commands.domRead.elementFrameDetached") };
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
	const styles = await locator.evaluate(
		(el, key) => {
			const style = getComputedStyle(el);
			return Object.fromEntries(
				(key ? [key] : Array.from(style)).map((name) => [
					name,
					style.getPropertyValue(name),
				]),
			);
		},
		property,
		driverOptions(),
	);
	return jsonResponse({ styles });
}
