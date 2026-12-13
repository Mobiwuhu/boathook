import type { BrowserContext, Page } from "playwright";
import type { TabState } from "../browser/tabs.ts";
import type { Response } from "../ipc/protocol.ts";
import type { TabRegistry } from "./tab.ts";

/**
 * Clear all session data without killing the daemon.
 * Continues through failures and reports warnings for any step that errors.
 */
export async function handleWipe(
	context: BrowserContext,
	tabs: TabRegistry,
	pageFor: (tab: TabState) => Page,
	signal?: AbortSignal,
): Promise<Response> {
	const warnings: string[] = [];
	const [initialTab, ...otherTabs] = tabs.list();
	const first = initialTab ?? (await tabs.newTab());

	for (const tab of otherTabs.reverse()) {
		signal?.throwIfAborted();
		try {
			await tabs.close(tab);
		} catch (err) {
			warnings.push(
				`Failed to close tab: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
	}
	signal?.throwIfAborted();
	tabs.activate(first);

	const page = pageFor(first);
	try {
		await page.goto("about:blank");
	} catch (err) {
		warnings.push(
			`Failed to navigate to about:blank: ${err instanceof Error ? err.message : String(err)}`,
		);
	}

	try {
		await context.clearCookies();
	} catch (err) {
		warnings.push(
			`Failed to clear cookies: ${err instanceof Error ? err.message : String(err)}`,
		);
	}

	try {
		await page.evaluate(() => {
			try {
				localStorage.clear();
			} catch {}
			try {
				sessionStorage.clear();
			} catch {}
		});
	} catch (err) {
		warnings.push(
			`Failed to clear storage: ${err instanceof Error ? err.message : String(err)}`,
		);
	}

	tabs.clearMemory(true);

	if (warnings.length > 0) {
		const warningLines = warnings.map((w) => `  ⚠ ${w}`).join("\n");
		return {
			ok: true,
			data: `Session wiped (with warnings).\n${warningLines}`,
		};
	}

	return { ok: true, data: "Session wiped." };
}
