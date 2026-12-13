import type { BrowserContext } from "playwright";
import type { ManagedTabs } from "../browser/tabs.ts";
import type { Response } from "../ipc/protocol.ts";

/**
 * Clear all session data without killing the daemon.
 * Continues through failures and reports warnings for any step that errors.
 */
export async function handleWipe(
	context: BrowserContext,
	tabs: ManagedTabs,
): Promise<Response> {
	const warnings: string[] = [];
	const [initialTab, ...otherTabs] = tabs.list();
	const first = initialTab ?? (await tabs.newTab());

	for (const tab of otherTabs.reverse()) {
		try {
			await tabs.close(tab);
		} catch (err) {
			warnings.push(
				`Failed to close tab: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
	}
	tabs.activate(first);

	const { page } = first;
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
