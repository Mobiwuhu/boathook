import { singleElement } from "../browser/refs.ts";
import type { DocumentRoot } from "../browser/tabs.ts";
import type { Response } from "../ipc/protocol.ts";
import { readField, readFields } from "./dom-read.ts";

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
		return { ok: false, error: "The target changed while reading attributes." };
	return {
		ok: true,
		data: attributes[0]?.value || `${target} has no attributes`,
	};
}
