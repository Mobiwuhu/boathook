import type { Page } from "playwright";
import type { Response } from "../ipc/protocol.ts";

export async function navigateHistory(
	page: Page,
	direction: "back" | "forward",
): Promise<Response> {
	try {
		const client = await page.context().newCDPSession(page);
		try {
			const { currentIndex, entries } = await client.send(
				"Page.getNavigationHistory",
			);
			if (
				direction === "back"
					? currentIndex <= 0
					: currentIndex >= entries.length - 1
			)
				return {
					ok: false,
					error:
						direction === "back"
							? "No previous page in history"
							: "No next page in history",
				};
		} finally {
			await client.detach();
		}
		// BFCache restores commit without a fresh DOMContentLoaded. Waiting on a
		// race with a URL poll leaves the driver operation running in the tab.
		if (direction === "back") await page.goBack({ waitUntil: "commit" });
		else await page.goForward({ waitUntil: "commit" });
		await page.evaluate(() => {
			if (document.readyState === "loading")
				return new Promise<void>((resolve) =>
					document.addEventListener("DOMContentLoaded", () => resolve(), {
						once: true,
					}),
				);
		});
		return { ok: true, data: await page.title() };
	} catch (error) {
		return {
			ok: false,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}
