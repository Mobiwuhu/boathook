import { pluginError } from "@boathook/plugin-sdk";
import { targetMatches } from "../browser/refs.ts";
import type { DocumentRoot } from "../browser/tabs.ts";
import { jsonResponse, type Response } from "../ipc/result.ts";

export async function handleElementCount(
	page: DocumentRoot,
	selector: string,
	json = false,
): Promise<Response> {
	try {
		const { count } = await targetMatches(page, selector);
		return json
			? jsonResponse({ count, selector })
			: { ok: true, data: String(count) };
	} catch (err) {
		return pluginError(err);
	}
}
