import type { RingBuffer } from "@boathook/plugin-sdk/utilities";
import type { ConsoleEntry } from "../browser/cdp-console.ts";
import type { Response } from "../ipc/protocol.ts";
import { jsonResponse } from "../ipc/result.ts";

const VALID_LEVELS = ["log", "info", "warning", "error", "debug"] as const;

export function formatConsoleEntries(entries: ConsoleEntry[]): string {
	return entries
		.map((entry) => {
			const level = entry.level.toUpperCase();
			const loc = entry.location;
			const locationLine = `        at ${loc.url}:${loc.lineNumber}:${loc.columnNumber}`;
			return `[${level}] ${entry.text}\n${locationLine}`;
		})
		.join("\n\n");
}

export function handleConsole(
	buffer: RingBuffer<ConsoleEntry>,
	args: string[],
	options?: { json?: boolean },
): Response {
	let levelFilter: string | undefined;
	let clear = false;

	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--level") {
			const next = args[i + 1];
			if (!next || next.startsWith("--")) {
				return { ok: false, error: "Missing value for --level." };
			}
			if (!VALID_LEVELS.includes(next as (typeof VALID_LEVELS)[number])) {
				return {
					ok: false,
					error: `Invalid level: ${next}. Valid levels: ${VALID_LEVELS.join(", ")}.`,
				};
			}
			levelFilter = next;
			i++;
		} else if (arg === "--clear") {
			clear = true;
		}
	}

	const filter = levelFilter
		? (entry: ConsoleEntry) => entry.level === levelFilter
		: undefined;

	if (clear && levelFilter) {
		return { ok: false, error: "Choose --level or --clear." };
	}
	const entries = clear ? buffer.drain() : buffer.peek(filter);

	if (options?.json) {
		return jsonResponse(entries);
	}

	if (entries.length === 0) {
		return { ok: true, data: "No console messages." };
	}

	return { ok: true, data: formatConsoleEntries(entries) };
}
