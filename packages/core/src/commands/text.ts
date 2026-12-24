import { driverOptions } from "../browser/driver.ts";
import type { DocumentRoot } from "../browser/tabs.ts";
import type { Response } from "../ipc/protocol.ts";

export function limitText(text: string) {
	return text.slice(0, 50_000);
}

export async function handleText(page: DocumentRoot): Promise<Response> {
	try {
		return {
			ok: true,
			data: limitText(await page.innerText("body", driverOptions())),
		};
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return { ok: false, error: message };
	}
}
