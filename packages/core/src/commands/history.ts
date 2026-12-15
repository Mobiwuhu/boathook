import type { Page } from "playwright";
import type { Response } from "../ipc/protocol.ts";
import { jsonResponse } from "../ipc/result.ts";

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

export async function pushHistory(page: Page, url: string): Promise<Response> {
	const result = await page.evaluate(
		(value) => {
			const previousUrl = location.href;
			const target = URL.parse(value, previousUrl);
			if (
				!target ||
				!["http:", "https:"].includes(target.protocol) ||
				target.origin !== location.origin ||
				target.username ||
				target.password
			)
				return null;
			const previousHistoryLength = history.length;
			history.pushState(null, "", target.href);
			dispatchEvent(new PopStateEvent("popstate", { state: history.state }));
			return {
				previousUrl,
				url: location.href,
				previousHistoryLength,
				historyLength: history.length,
			};
		},
		url,
		false,
	);
	if (!result)
		return {
			ok: false,
			code: "PUSHSTATE_INVALID_URL",
			exitCode: 2,
			error:
				"Choose a same-origin HTTP(S) destination without embedded credentials.",
		};
	return jsonResponse(result);
}
