import { t } from "@boathook/i18n";
import type { Page } from "playwright";
import { driverOptions, withCDPSession } from "../browser/driver.ts";
import { jsonResponse, type Response } from "../ipc/result.ts";

export async function navigateHistory(
	page: Page,
	direction: "back" | "forward",
	request: { readonly json?: boolean } = {},
): Promise<Response> {
	try {
		const { currentIndex, entries } = await withCDPSession(page, (cdp) =>
			cdp.send("Page.getNavigationHistory"),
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
						? t("commands.history.noPreviousPageInHistory")
						: t("commands.history.noNextPageInHistory"),
			};

		// Same-document navigation can commit without a new DOMContentLoaded.
		// Await the driver operation before checking the document's ready state.
		const options = {
			waitUntil: "commit" as const,
			...driverOptions(),
		};
		if (direction === "back") await page.goBack(options);
		else await page.goForward(options);
		await page.evaluate(() => {
			if (document.readyState === "loading")
				return new Promise<void>((resolve) =>
					document.addEventListener("DOMContentLoaded", () => resolve(), {
						once: true,
					}),
				);
		});
		const title = await page.title();
		return request.json
			? jsonResponse({ title, url: page.url() })
			: { ok: true, data: title };
	} catch (error) {
		return {
			ok: false,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}
