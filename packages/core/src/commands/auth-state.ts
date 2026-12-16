import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "incur";
import type { BrowserContext, Page } from "playwright";
import type { Response } from "../ipc/protocol.ts";
import { browserTimeout } from "../runtime/timeout.ts";
import { readJson, writeRecord } from "../storage/files.ts";
import type { ContextInvocation } from "./definitions/definition.ts";
import { httpOrigin } from "./web-origin.ts";

function countLocalStorage(origins: { localStorage: unknown[] }[]): number {
	let count = 0;
	for (const origin of origins) {
		count += origin.localStorage.length;
	}
	return count;
}

export async function saveAuthState(
	context: BrowserContext,
	path: string,
): Promise<Response> {
	try {
		mkdirSync(dirname(path), { recursive: true });

		const state = await context.storageState();
		await writeRecord(path, state);

		const cookieCount = state.cookies.length;
		const lsCount = countLocalStorage(state.origins);

		return {
			ok: true,
			data: `Auth state saved to ${path} (${cookieCount} cookie${cookieCount !== 1 ? "s" : ""}, ${lsCount} localStorage entr${lsCount !== 1 ? "ies" : "y"}).`,
		};
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return { ok: false, error: message };
	}
}

const item = z.object({ name: z.string(), value: z.string() });
const authState = z.object({
	cookies: z.array(
		item
			.extend({ domain: z.string().min(1), path: z.string().min(1) })
			.passthrough(),
	),
	origins: z.array(
		z.object({
			origin: z.string().refine((v) => httpOrigin(v)?.origin === v),
			localStorage: z.array(item),
		}),
	),
});

export async function loadAuthState(
	{
		sessionContext,
		withScratchPage,
		executionDeadline,
	}: Pick<
		ContextInvocation,
		"sessionContext" | "withScratchPage" | "executionDeadline"
	>,
	page: Page,
	path: string,
): Promise<Response> {
	let state: z.output<typeof authState> | null;
	try {
		state = await readJson(path, authState);
	} catch (err) {
		return {
			ok: false,
			error: `Invalid auth state file: ${path} (${err instanceof SyntaxError ? "malformed JSON" : "invalid state"})`,
		};
	}
	if (!state) return { ok: false, error: `File not found: ${path}` };
	try {
		const origins = state.origins.filter(
			({ localStorage }) => localStorage.length > 0,
		);
		if (origins.length)
			await withScratchPage(async (scratch) => {
				// Use an intercepted empty document as Playwright does for storage state.
				// Only merge the supplied entries, leaving unrelated session data intact.
				const marker = crypto.randomUUID();
				await scratch.route("**/*", (route) =>
					route.fulfill({
						contentType: "text/html",
						body: `<main id="${marker}"></main>`,
					}),
				);
				for (const { origin, localStorage: items } of origins) {
					await scratch.goto(origin, {
						waitUntil: "domcontentloaded",
						timeout: browserTimeout(executionDeadline),
					});
					await scratch.evaluate(
						({ origin, marker, items }) => {
							if (
								location.origin !== origin ||
								!document.getElementById(marker)
							)
								throw new Error(
									"Expected a private document at the requested origin.",
								);
							for (const { name, value } of items)
								localStorage.setItem(name, value);
						},
						{ origin, marker, items },
					);
				}
			});
		if (state.cookies.length) await sessionContext.addCookies(state.cookies);
		await page.reload({
			waitUntil: "domcontentloaded",
			timeout: browserTimeout(executionDeadline),
		});
		const cookieCount = state.cookies.length;
		const lsCount = countLocalStorage(state.origins);

		return {
			ok: true,
			data: `Auth state loaded from ${path} (${cookieCount} cookie${cookieCount !== 1 ? "s" : ""}, ${lsCount} localStorage entr${lsCount !== 1 ? "ies" : "y"}). Page reloaded.`,
		};
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return { ok: false, error: message };
	}
}
