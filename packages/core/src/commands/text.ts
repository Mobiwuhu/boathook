import { driverOptions } from "../browser/driver.ts";
import type { DocumentRoot } from "../browser/tabs.ts";
import { jsonResponse, type Response } from "../ipc/result.ts";

export function limitContent(raw: string, limit = 50_000) {
	// Avoid splitting a UTF-16 surrogate pair at the boundary.
	if (raw.length <= limit) return { content: raw, truncated: false };
	const end = (raw.codePointAt(limit - 1) ?? 0) > 0xffff ? limit - 1 : limit;
	return { content: raw.slice(0, end), truncated: true };
}
export function textResult(raw: string, json: boolean): Response {
	const { content: text, truncated } = limitContent(raw);
	return json ? jsonResponse({ text, truncated }) : { ok: true, data: text };
}
export async function handleText(
	page: DocumentRoot,
	json = false,
): Promise<Response> {
	try {
		return textResult(await page.innerText("body", driverOptions()), json);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return { ok: false, error: message };
	}
}
