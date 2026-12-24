import { t } from "@boathook/i18n";
import type { Page } from "playwright";
import type { Response } from "../ipc/protocol.ts";
import { browserTimeout } from "../runtime/timeout.ts";

export async function navigateHistory(
	page: Page,
	direction: "back" | "forward",
	deadline?: number,
	signal?: AbortSignal,
): Promise<Response> {
	try {
		const client = await page.context().newCDPSession(page);
		try {
			const { currentIndex, entries } = await client.send(
				"Page.getNavigationHistory",
				undefined,
				{ timeout: browserTimeout(deadline), signal },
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
		} finally {
			await client.detach();
		}
		// Same-document navigation can commit without a new DOMContentLoaded.
		// Await the driver operation before checking the document's ready state.
		const options = {
			waitUntil: "commit" as const,
			timeout: browserTimeout(deadline),
			signal,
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
		return { ok: true, data: await page.title() };
	} catch (error) {
		return {
			ok: false,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}
