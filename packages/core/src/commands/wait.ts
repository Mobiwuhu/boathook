import { setTimeout as sleep } from "node:timers/promises";
import { compileSafePattern } from "@boathook/plugin-sdk/utilities";
import type { Page } from "playwright";
import { resolveLocator } from "../browser/refs.ts";
import type { Response } from "../ipc/protocol.ts";
import { DEFAULT_TIMEOUT_MS } from "../runtime/timeout.ts";

const POLL_INTERVAL_MS = 100;

/**
 * Wait for a condition before proceeding. Useful for SPAs where client-side
 * navigation doesn't trigger full page loads.
 *
 * The polling budget starts with the command and may be shortened by the
 * enclosing flow's deadline or aborted when the session shuts down.
 */
export async function handleWait(
	page: Page,
	args: string[],
	timeoutMs: number = DEFAULT_TIMEOUT_MS,
	signal?: AbortSignal,
): Promise<Response> {
	const subcommand = args[0];

	if (!subcommand) {
		return {
			ok: false,
			error:
				"Usage: boathook --session NAME wait <url|url-pattern|text|visible|hidden|network-idle|delay>\n\nTypes:\n  url <substring>            Wait until URL contains substring\n  url-pattern <regex>        Wait until URL matches a regular expression\n  text <string>              Wait until page text contains string\n  visible <selector|@ref>    Wait until element is visible\n  hidden <selector|@ref>     Wait until element disappears\n  network-idle               Wait until no pending network requests\n  delay <ms>                       Wait for a fixed delay in milliseconds",
		};
	}

	const deadline = performance.now() + Math.max(1, timeoutMs);
	const pause = () =>
		sleep(
			Math.min(POLL_INTERVAL_MS, Math.max(1, deadline - performance.now())),
			undefined,
			{ signal },
		);

	try {
		switch (subcommand) {
			case "url":
			case "url-pattern":
				return await waitUrl(page, subcommand, args[1], deadline, pause);
			case "text":
				return await waitText(page, args.slice(1), deadline, pause);
			case "visible":
				return await waitVisible(page, args.slice(1), deadline, pause);
			case "hidden":
				return await waitHidden(page, args.slice(1), deadline, pause);
			case "network-idle":
				return await waitNetworkIdle(page, timeoutMs);
			case "delay": {
				const ms = Number(args[1]);
				if (Number.isFinite(ms) && ms > 0) {
					await sleep(Math.min(ms, timeoutMs), undefined, { signal });
					return ms <= timeoutMs
						? { ok: true, data: `Waited ${ms}ms` }
						: timedOut("delay");
				}
				return { ok: false, error: "Usage: wait delay <ms>" };
			}
			default: {
				return {
					ok: false,
					error: `Unknown wait type: '${subcommand}'. Valid types: url, url-pattern, text, visible, hidden, network-idle, delay`,
				};
			}
		}
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return { ok: false, error: message };
	}
}

function timedOut(what: string): Response {
	return { ok: false, error: `Timed out waiting for ${what}` };
}

async function waitUrl(
	page: Page,
	mode: "url" | "url-pattern",
	value: string | undefined,
	deadline: number,
	pause: () => Promise<void>,
): Promise<Response> {
	if (!value) {
		const argument = mode === "url" ? "<substring>" : "<regex>";
		return {
			ok: false,
			error: `Usage: boathook --session NAME wait ${mode} ${argument}`,
		};
	}
	const pattern =
		mode === "url-pattern" ? compileSafePattern(value) : undefined;
	while (!(pattern ? pattern.test(page.url()) : page.url().includes(value))) {
		if (performance.now() >= deadline)
			return timedOut(`URL to ${pattern ? "match" : "contain"} "${value}"`);
		await pause();
	}
	return {
		ok: true,
		data: `URL ${pattern ? "matches" : "contains"} "${value}"`,
	};
}

async function waitText(
	page: Page,
	args: string[],
	deadline: number,
	pause: () => Promise<void>,
): Promise<Response> {
	const text = args[0];
	if (!text) {
		return {
			ok: false,
			error: "Usage: boathook --session NAME wait text <string>",
		};
	}

	while (true) {
		try {
			const bodyText = await page.innerText("body", {
				timeout: Math.max(1, deadline - performance.now()),
			});
			if (bodyText.includes(text)) {
				return { ok: true, data: `Page contains "${text}"` };
			}
		} catch {
			// Page may not be ready yet
		}
		if (performance.now() >= deadline) {
			return timedOut(`page text to contain "${text}"`);
		}
		await pause();
	}
}

async function waitVisible(
	page: Page,
	args: string[],
	deadline: number,
	pause: () => Promise<void>,
): Promise<Response> {
	const target = args[0];
	if (!target) {
		return {
			ok: false,
			error: "Usage: boathook --session NAME wait visible <selector|@ref>",
		};
	}

	const resolved = resolveLocator(page, target);
	if ("error" in resolved) {
		return { ok: false, error: resolved.error };
	}

	while (true) {
		try {
			const visible = await resolved.locator.first().isVisible();
			if (visible) {
				return { ok: true, data: `Element "${target}" is visible` };
			}
		} catch {
			// Element not found yet
		}
		if (performance.now() >= deadline) {
			return timedOut(`element "${target}" to become visible`);
		}
		await pause();
	}
}

async function waitHidden(
	page: Page,
	args: string[],
	deadline: number,
	pause: () => Promise<void>,
): Promise<Response> {
	const target = args[0];
	if (!target) {
		return {
			ok: false,
			error: "Usage: boathook --session NAME wait hidden <selector|@ref>",
		};
	}

	const resolved = resolveLocator(page, target);
	if ("error" in resolved) {
		return { ok: false, error: resolved.error };
	}

	while (true) {
		try {
			const visible = await resolved.locator.first().isVisible();
			if (!visible) {
				return { ok: true, data: `Element "${target}" is hidden` };
			}
		} catch {
			// Element not found = hidden
			return { ok: true, data: `Element "${target}" is hidden` };
		}
		if (performance.now() >= deadline) {
			return timedOut(`element "${target}" to become hidden`);
		}
		await pause();
	}
}

async function waitNetworkIdle(page: Page, timeout: number): Promise<Response> {
	try {
		await page.waitForLoadState("networkidle", { timeout });
		return { ok: true, data: "Reached network idle" };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return {
			ok: false,
			error: `Timed out waiting for network idle: ${message}`,
		};
	}
}
