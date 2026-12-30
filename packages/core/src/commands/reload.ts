import type { Page } from "playwright";
import { driverOptions, withCDPSession } from "../browser/driver.ts";
import { jsonResponse, type Response } from "../ipc/result.ts";

export async function handleReload(
	page: Page,
	hard = false,
	request: { readonly json?: boolean } = {},
): Promise<Response> {
	try {
		if (hard) {
			await withCDPSession(page, (cdp) =>
				cdp.send("Network.clearBrowserCache"),
			);
		}
		await page.reload({ ...driverOptions(), waitUntil: "domcontentloaded" });
		const title = await page.title();
		if (request.json) return jsonResponse({ title, url: page.url(), hard });
		return { ok: true, data: title };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return { ok: false, error: message };
	}
}
