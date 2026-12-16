import type { Page } from "playwright";
import type { Response } from "../ipc/protocol.ts";

export async function handleReload(
	page: Page,
	hard = false,
): Promise<Response> {
	try {
		if (hard) {
			const client = await page.context().newCDPSession(page);
			try {
				await client.send("Network.clearBrowserCache");
			} finally {
				await client.detach();
			}
		}
		await page.reload({ waitUntil: "domcontentloaded" });
		const title = await page.title();
		return { ok: true, data: title };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return { ok: false, error: message };
	}
}
