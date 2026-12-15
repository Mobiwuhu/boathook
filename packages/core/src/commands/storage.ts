import type { Page } from "playwright";
import type { Response } from "../ipc/protocol.ts";
import { jsonResponse } from "../ipc/result.ts";
import { httpOrigin } from "./web-origin.ts";

export type StorageType = "local" | "session";
type Operation =
	| { action: "get"; key?: string; values: boolean }
	| { action: "set"; key: string; value: string; origin: string }
	| { action: "clear"; key?: string; origin: string; dryRun: boolean };

export async function handleStorage(
	page: Page,
	type: StorageType,
	operation: Operation,
	json?: boolean,
): Promise<Response> {
	const area = type === "local" ? "localStorage" : "sessionStorage";
	if (operation.action !== "get") {
		const url = httpOrigin(operation.origin);
		if (!url)
			return { ok: false, error: "--origin must be an HTTP(S) origin." };
		operation = { ...operation, origin: url.origin };
	}
	try {
		const result = await page.evaluate(
			({ area, operation }) => {
				if (
					operation.action !== "get" &&
					(!["http:", "https:"].includes(location.protocol) ||
						location.origin !== operation.origin)
				) {
					return { kind: "origin-mismatch" } as const;
				}
				const storage = area === "localStorage" ? localStorage : sessionStorage;
				const { key } = operation;
				if (operation.action === "set") {
					storage.setItem(operation.key, operation.value);
					return {
						kind: "set",
						origin: operation.origin,
						key: operation.key,
					} as const;
				}
				if (operation.action === "clear") {
					const count =
						key === undefined
							? storage.length
							: Number(storage.getItem(key) !== null);
					if (!operation.dryRun) {
						if (key === undefined) storage.clear();
						else storage.removeItem(key);
					}
					return {
						kind: "clear",
						origin: operation.origin,
						key,
						count,
						dryRun: operation.dryRun,
					} as const;
				}
				if (key !== undefined)
					return { kind: "value", key, value: storage.getItem(key) } as const;
				const keys: string[] = [];
				for (let index = 0; index < storage.length; index++) {
					const key = storage.key(index);
					if (key !== null) keys.push(key);
				}
				keys.sort();
				return {
					kind: "entries",
					entries: keys.map((key) =>
						operation.values ? { key, value: storage.getItem(key) } : { key },
					),
				} as const;
			},
			{ area, operation },
		);
		switch (result.kind) {
			case "origin-mismatch":
				return {
					ok: false,
					error: "--origin must match the selected tab's top-level origin.",
				};
			case "set":
				return json
					? jsonResponse({ origin: result.origin, type, key: result.key })
					: {
							ok: true,
							data: `Set ${JSON.stringify(result.key)} in ${area} for ${result.origin}.`,
						};
			case "clear": {
				const { origin, key, count, dryRun } = result;
				const selection = key === undefined ? "all keys" : JSON.stringify(key);
				return json
					? jsonResponse({ origin, type, key, count, dryRun })
					: {
							ok: true,
							data: `${dryRun ? "Would clear" : "Cleared"} ${count} ${area} entries (${selection}) for ${origin}.`,
						};
			}
			case "value":
				return json
					? jsonResponse({ key: result.key, value: result.value })
					: {
							ok: true,
							data:
								result.value === null
									? "Key not found."
									: JSON.stringify(result.value),
						};
			case "entries":
				return json
					? jsonResponse(result.entries)
					: {
							ok: true,
							data:
								result.entries
									.map((entry) =>
										"value" in entry
											? `${JSON.stringify(entry.key)} = ${JSON.stringify(entry.value)}`
											: JSON.stringify(entry.key),
									)
									.join("\n") || `No ${area} entries.`,
						};
		}
	} catch {
		return {
			ok: false,
			error: `Unable to ${operation.action} ${area} in the selected tab.`,
		};
	}
}
