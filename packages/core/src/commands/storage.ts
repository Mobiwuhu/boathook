import type { Page } from "playwright";
import type { Response } from "../ipc/protocol.ts";
import { jsonResponse } from "../ipc/result.ts";

export async function handleStorage(
	page: Page,
	args: string[],
	options?: { json?: boolean },
): Promise<Response> {
	const subcommand = args[0];

	if (!subcommand || (subcommand !== "local" && subcommand !== "session")) {
		return {
			ok: false,
			error: "Usage: boathook --session NAME storage <local|session>",
		};
	}

	try {
		const storageType =
			subcommand === "local" ? "localStorage" : "sessionStorage";

		const entries = await page.evaluate((type) => {
			const storage = type === "localStorage" ? localStorage : sessionStorage;
			const result: Record<string, string> = {};
			for (let i = 0; i < storage.length; i++) {
				const key = storage.key(i);
				if (key !== null) {
					result[key] = storage.getItem(key) ?? "";
				}
			}
			return result;
		}, storageType);

		if (options?.json) {
			return jsonResponse(entries);
		}

		const items = Object.entries(entries);
		if (items.length === 0) {
			return { ok: true, data: `No ${storageType} entries.` };
		}

		const lines = items.map(([k, val]) => {
			const display = val.length > 100 ? `${val.slice(0, 100)}...` : val;
			return `${k} = ${display}`;
		});

		return { ok: true, data: lines.join("\n") };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return { ok: false, error: message };
	}
}
