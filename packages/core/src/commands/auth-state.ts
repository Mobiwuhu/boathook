import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import type { BrowserContext, Page } from "playwright";
import { z } from "zod";
import { driverOptions } from "../browser/driver.ts";
import { jsonResponse, type Response } from "../ipc/result.ts";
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
	json = false,
): Promise<Response> {
	try {
		mkdirSync(dirname(path), { recursive: true });

		const state = await context.storageState();
		await writeRecord(path, state);

		const cookieCount = state.cookies.length;
		const lsCount = countLocalStorage(state.origins);
		if (json)
			return jsonResponse({ path, cookieCount, localStorageCount: lsCount });

		return {
			ok: true,
			data: t("commands.authState.authStateSavedCookieLocalstorageEntr", {
				path,
				cookieCount,
				suffix: cookieCount !== 1 ? "s" : "",
				lsCount,
				suffix2: lsCount !== 1 ? "ies" : "y",
			}),
		};
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return { ok: false, error: message };
	}
}

const item = z.object({ name: z.string(), value: z.string() });
const authState = z.object({
	cookies: z.array(
		item.extend({
			domain: z.string().min(1),
			path: z.string().startsWith("/"),
			// Patchright accepts a session cookie (-1) or a Unix timestamp through 9999.
			expires: z
				.union([z.literal(-1), z.number().min(0).max(253402300799)])
				.optional(),
			httpOnly: z.boolean().optional(),
			secure: z.boolean().optional(),
			sameSite: z.enum(["Strict", "Lax", "None"]).optional(),
			partitionKey: z.string().optional(),
			_crHasCrossSiteAncestor: z.boolean().optional(),
		}),
	),
	origins: z.array(
		z.object({
			origin: z.string().refine((v) => httpOrigin(v)?.origin === v),
			localStorage: z.array(item),
		}),
	),
});

export async function readAuthState(path: string) {
	const state = await readJson(path, authState).catch((err) => {
		// Parser errors can contain raw credentials. Only report the error category.
		throw new CommandError(
			"INVALID_AUTH_STATE",
			t("commands.authState.invalidAuthStateFile", {
				path,
				suffix:
					err instanceof SyntaxError
						? t("commands.authState.malformedJson")
						: t("commands.authState.invalidState"),
			}),
		);
	});
	if (!state)
		throw new CommandError(
			"FILE_NOT_FOUND",
			t("commands.authState.fileNotFound", { path }),
		);
	return state;
}

export async function loadAuthState(
	{
		sessionContext,
		withScratchPage,
	}: Pick<ContextInvocation, "sessionContext" | "withScratchPage">,
	page: Page,
	path: string,
	json = false,
): Promise<Response> {
	try {
		const state = await readAuthState(path);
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
						body: /* i18n-technical: Machine-readable syntax or value */ `<main id="${marker}"></main>`,
					}),
				);
				for (const { origin, localStorage: items } of origins) {
					await scratch.goto(origin, {
						waitUntil: "domcontentloaded",
						...driverOptions(),
					});
					await scratch.evaluate(
						({ origin, marker, items, expectedPrivateDocument }) => {
							if (
								location.origin !== origin ||
								!document.getElementById(marker)
							)
								throw new Error(expectedPrivateDocument);
							for (const { name, value } of items)
								localStorage.setItem(name, value);
						},
						{
							origin,
							marker,
							items,
							expectedPrivateDocument: t(
								"commands.authState.expectedPrivateDocument",
							),
						},
					);
				}
			});
		if (state.cookies.length) await sessionContext.addCookies(state.cookies);
		await page.reload({
			waitUntil: "domcontentloaded",
			...driverOptions(),
		});
		const cookieCount = state.cookies.length;
		const lsCount = countLocalStorage(state.origins);
		if (json)
			return jsonResponse({ path, cookieCount, localStorageCount: lsCount });

		return {
			ok: true,
			data: t("commands.authState.authStateLoadedFromCookieLocalstorage", {
				path,
				cookieCount,
				suffix: cookieCount !== 1 ? "s" : "",
				lsCount,
				suffix2: lsCount !== 1 ? "ies" : "y",
			}),
		};
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return { ok: false, error: message };
	}
}
