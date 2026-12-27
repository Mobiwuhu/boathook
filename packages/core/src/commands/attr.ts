import { t } from "@boathook/i18n";
import { singleElement } from "../browser/refs.ts";
import type { DocumentRoot } from "../browser/tabs.ts";
import type { Response } from "../ipc/protocol.ts";
import { jsonResponse } from "../ipc/result.ts";
import { readFields } from "./dom-fields.ts";
import { readField } from "./dom-read.ts";

export async function handleAttr(
	page: DocumentRoot,
	target: string,
	attribute?: string,
	json?: boolean,
): Promise<Response> {
	const locator = await singleElement(page, target);
	if (attribute !== undefined) return readField(locator, json, attribute);
	const attributes = await readFields(locator, { kind: "attributes" });
	if (attributes.length !== 1)
		return {
			ok: false,
			error: t("commands.attr.targetChangedWhileReadingAttributes"),
		};
	const entries = attributes[0]?.attributes ?? [];
	if (json) {
		const redacted = entries
			.filter(([, value]) => value === null)
			.map(([name]) => name);
		return jsonResponse({
			attributes: Object.fromEntries(entries),
			...(redacted.length && { redacted }),
		});
	}
	const text = entries
		.map(([name, value]) => `${name}=${value ?? "[redacted]"}`)
		.join("\n");
	return {
		ok: true,
		data: text || t("commands.attr.noAttributes", { target }),
	};
}
