import { t } from "@boathook/i18n";
import type { Locator, Page } from "playwright";
import { driverOptions } from "../browser/driver.ts";
import { jsonResponse, type Response } from "../ipc/result.ts";
import { readFields } from "./dom-fields.ts";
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
