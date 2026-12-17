import { t } from "@boathook/i18n";
import type { RingBuffer } from "@boathook/plugin-sdk/utilities";
import type { ConsoleEntry } from "../browser/cdp-console.ts";
import type { PageDiagnostics } from "../browser/page-diagnostics.ts";
import type { Response } from "../ipc/protocol.ts";
import { jsonResponse } from "../ipc/result.ts";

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
	{ level, clear, json }: { level?: string; clear?: boolean; json?: boolean },
): Response {
	const filter = level
		? (entry: ConsoleEntry) => entry.level === level
		: undefined;
	const entries = clear ? buffer.drain() : buffer.peek(filter);

	if (json) {
		return jsonResponse(entries);
	}

	if (entries.length === 0) {
		return { ok: true, data: t("commands.console.noConsoleMessages") };
	}

	return { ok: true, data: formatConsoleEntries(entries) };
}

export function listExceptions(
	diagnostics: PageDiagnostics,
	clear: boolean,
	json?: boolean,
): Response {
	const errors = diagnostics.pageErrors(clear);
	return json
		? jsonResponse(errors)
		: {
				ok: true,
				data:
					errors.map(({ message }) => message).join("\n") ||
					t("commands.console.noUncaughtErrors"),
			};
}
