import { refLocator, resolveRef } from "../browser/refs.ts";
import type { DocumentRoot } from "../browser/tabs.ts";
import type { Response } from "../ipc/protocol.ts";
import { handleSnapshot } from "./snapshot.ts";

export async function handleClick(
	page: DocumentRoot,
	args: string[],
	options?: { autoSnapshot?: boolean },
): Promise<Response> {
	const ref = args[0];
	if (!ref || !ref.startsWith("@")) {
		return {
			ok: false,
			error:
				"Usage: boathook --session NAME click <@ref> — ref must start with @",
		};
	}

	const resolved = resolveRef(ref);
	if ("error" in resolved) {
		return { ok: false, error: resolved.error };
	}

	try {
		const locator = refLocator(page, resolved);
		if (!(await locator.count()))
			return {
				ok: false,
				code: "STALE_REF",
				error: "The original node is detached or replaced. Run snapshot again.",
			};

		// Track URL before click to detect navigation (only if auto-snapshot)
		const urlBefore = options?.autoSnapshot ? page.url() : undefined;
		await locator.click({ timeout: 10_000 });

		let result = `Clicked ${ref} [${resolved.role}] "${resolved.name}"`;

		// Auto-snapshot: if the click caused navigation, re-snapshot for fresh refs
		if (options?.autoSnapshot) {
			// Brief wait for potential navigation
			await page
				.waitForLoadState("domcontentloaded", { timeout: 3_000 })
				.catch(() => {});
			const urlAfter = page.url();
			if (urlBefore && urlAfter !== urlBefore) {
				result += `\nNavigated to: ${urlAfter}`;
			}
			const snapshotResult = await handleSnapshot(page);
			if (snapshotResult.ok) {
				return { ok: true, data: `${result}\n\n${snapshotResult.data}` };
			}
		}

		return { ok: true, data: result };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return { ok: false, error: message };
	}
}
