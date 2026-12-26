import type { Page } from "playwright";
import { jsonResponse, type Response } from "../ipc/result.ts";

export async function handleTitle(page: Page, json = false): Promise<Response> {
	try {
		const title = await page.title();
		return json ? jsonResponse({ title }) : { ok: true, data: title };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return { ok: false, error: message };
	}
}
