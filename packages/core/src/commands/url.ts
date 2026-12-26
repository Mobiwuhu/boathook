import type { Page } from "playwright";
import { jsonResponse, type Response } from "../ipc/result.ts";

export async function handleUrl(page: Page, json = false): Promise<Response> {
	try {
		const url = page.url();
		return json ? jsonResponse({ url }) : { ok: true, data: url };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return { ok: false, error: message };
	}
}
