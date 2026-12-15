import type { DocumentRoot } from "../browser/tabs.ts";

import type { Response } from "../ipc/protocol.ts";

const MAX_TEXT_LENGTH = 50_000;

export async function handleText(
	page: DocumentRoot,
	budgeted = false,
): Promise<Response> {
	try {
		let text = await page.innerText("body");
		if (!budgeted && text.length > MAX_TEXT_LENGTH) {
			text = text.slice(0, MAX_TEXT_LENGTH);
		}
		return { ok: true, data: text };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return { ok: false, error: message };
	}
}
