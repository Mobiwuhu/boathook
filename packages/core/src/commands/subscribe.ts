import { t } from "@boathook/i18n";
import type { Page } from "playwright";
import type { ConsoleBuffer } from "../browser/cdp-console.ts";
import { jsonResponse, type Response } from "../ipc/result.ts";
import {
	type ExecutionScope,
	stepTimeout,
	waitForResult,
} from "../runtime/timeout.ts";

export const SUBSCRIBE_DEFAULT_IDLE_SECONDS = 5;
export const SUBSCRIBE_MAX_CAPTURE_SECONDS = 60;

export async function handleSubscribe(
	page: Page,
	consoleBuffer: ConsoleBuffer,
	options: {
		events?: string;
		level?: string;
		status?: string;
		idleTimeout: number;
	},
	{ executionDeadline, signal }: ExecutionScope,
	json = false,
): Promise<Response> {
	const eventTypes = options.events?.split(",") ?? [
		"navigation",
		"console",
		"network",
	];

	const validEvents = new Set([
		"navigation",
		"console",
		"network",
		"dialog",
		"download",
		"error",
	]);

	for (const ev of eventTypes) {
		if (!validEvents.has(ev)) {
			return {
				ok: false,
				code: "INVALID_ARGUMENTS",
				exitCode: 2,
				error: t("commands.subscribe.unknownEventTypeValidTypes", {
					ev,
					value: [...validEvents].join(", "),
				}),
			};
		}
	}

	const idleMs = Math.ceil(options.idleTimeout * 1_000);
	const captureLimitMs = stepTimeout(
		executionDeadline,
		SUBSCRIBE_MAX_CAPTURE_SECONDS * 1_000,
	);
	if (idleMs > captureLimitMs) {
		return {
			ok: false,
			code: "INVALID_ARGUMENTS",
			exitCode: 2,
			error: t("commands.subscribe.remainingCommandTimeoutTooShortIdle"),
		};
	}

	const events: Record<string, unknown>[] = [];
	const listeners: (() => void)[] = [];
	const finished = Promise.withResolvers<void>();
	const idleTimer = setTimeout(finished.resolve, idleMs);
	const limitTimer = setTimeout(finished.resolve, captureLimitMs);
	const endCapture = () => finished.resolve();

	const addEvent = (event: Record<string, unknown>) => {
		events.push(event);
		idleTimer.refresh();
	};

	if (eventTypes.includes("console")) {
		listeners.push(
			consoleBuffer.subscribe(({ level, text, location, timestamp }) => {
				if (options.level && level !== options.level) return;
				addEvent({
					ts: new Date(timestamp).toISOString(),
					event: "console",
					data: {
						level,
						text,
						source: location.url,
						line: location.lineNumber,
					},
				});
			}),
		);
	}

	if (eventTypes.includes("navigation")) {
		const handler = (frame: { url: () => string }) => {
			if (frame === page.mainFrame()) {
				addEvent({
					ts: new Date().toISOString(),
					event: "navigation",
					data: { url: frame.url() },
				});
			}
		};
		page.on("framenavigated", handler);
		listeners.push(() => page.off("framenavigated", handler));
	}

	if (eventTypes.includes("dialog")) {
		const handler = (dialog: { type: () => string; message: () => string }) => {
			addEvent({
				ts: new Date().toISOString(),
				event: "dialog",
				data: { type: dialog.type(), message: dialog.message() },
			});
		};
		page.on("dialog", handler);
		listeners.push(() => page.off("dialog", handler));
	}

	if (eventTypes.includes("network")) {
		const handler = (response: {
			url: () => string;
			status: () => number;
			request: () => { method: () => string };
		}) => {
			const status = response.status();
			if (options.status && String(status) !== options.status) return;
			addEvent({
				ts: new Date().toISOString(),
				event: "network",
				data: {
					url: response.url(),
					status,
					method: response.request().method(),
				},
			});
		};
		page.on("response", handler);
		listeners.push(() => page.off("response", handler));
	}

	if (eventTypes.includes("download")) {
		const handler = (download: {
			url: () => string;
			suggestedFilename: () => string;
		}) => {
			addEvent({
				ts: new Date().toISOString(),
				event: "download",
				data: {
					url: download.url(),
					filename: download.suggestedFilename(),
				},
			});
		};
		page.on("download", handler);
		listeners.push(() => page.off("download", handler));
	}

	if (eventTypes.includes("error")) {
		const handler = (error: Error) => {
			addEvent({
				ts: new Date().toISOString(),
				event: "error",
				data: {
					message: error.message,
					stack: error.stack,
				},
			});
		};
		page.on("pageerror", handler);
		listeners.push(() => page.off("pageerror", handler));
	}

	try {
		page.once("close", endCapture);
		await waitForResult(signal, finished.promise);
	} finally {
		clearTimeout(idleTimer);
		clearTimeout(limitTimer);
		page.off("close", endCapture);
		for (const cleanup of listeners) cleanup();
	}

	if (json) return jsonResponse(events);
	return {
		ok: true,
		data: events.map((event) => JSON.stringify(event)).join("\n"),
	};
}
