import { t } from "@boathook/i18n";
import { z } from "incur";
import type { BrowserContext, Page } from "playwright";
import type { Response } from "../ipc/protocol.ts";
import { jsonResponse } from "../ipc/result.ts";

export async function getCookies(
	context: BrowserContext,
	domain?: string,
	json?: boolean,
): Promise<Response> {
	try {
		const cookies = (await context.cookies())
			.filter(
				(cookie) =>
					!domain ||
					cookie.domain === domain ||
					cookie.domain === `.${domain}` ||
					(cookie.domain.startsWith(".") && domain.endsWith(cookie.domain)),
			)
			.map(({ value: _value, ...cookie }) => cookie);
		if (json) return jsonResponse(cookies);
		return {
			ok: true,
			data:
				cookies
					.map(
						(cookie) =>
							`${cookie.name} (domain=${cookie.domain}, path=${cookie.path}, secure=${cookie.secure}, httpOnly=${cookie.httpOnly}, expires=${cookie.expires})`,
					)
					.join("\n") || t("commands.cookies.none"),
		};
	} catch {
		return { ok: false, error: t("commands.cookies.unableReadCookies") };
	}
}

export const cookieName = z.string().regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/, {
	error: () => t("commands.cookies.invalidCookieName"),
});
export const cookieValue = z
	.string()
	.regex(/^[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]*$/, {
		error: () => t("commands.cookies.invalidCookieValue"),
	});
export const cookiePath = z
	.string()
	.refine((path) => path.startsWith("/") && !/[;\r\n\0]/.test(path), {
		error: () => t("commands.cookies.pathMustBeAnAbsoluteCookie"),
	});

type CookieScope = { url: string; path?: string };
function selectedOrigin(page: Page, url: string): URL | undefined {
	const origin = new URL(url);
	const current = URL.parse(page.url());
	return current?.protocol === origin.protocol &&
		current.origin === origin.origin
		? origin
		: undefined;
}

export async function setCookie(
	context: BrowserContext,
	page: Page,
	name: string,
	value: string,
	{
		url,
		path = "/",
		expires,
		secure,
		httpOnly,
		sameSite,
	}: CookieScope & {
		expires?: number;
		secure: boolean;
		httpOnly: boolean;
		sameSite?: "Strict" | "Lax" | "None";
	},
	json?: boolean,
): Promise<Response> {
	const origin = selectedOrigin(page, url);
	if (!origin)
		return {
			ok: false,
			error: t("commands.cookies.urlMustMatchSelectedTabS"),
		};

	try {
		await context.addCookies([
			{
				name,
				value,
				domain: origin.hostname,
				path,
				expires,
				secure,
				httpOnly,
				sameSite,
			},
		]);
		const entry = (await context.cookies()).find(
			(cookie) =>
				cookie.name === name &&
				cookie.domain === origin.hostname &&
				cookie.path === path &&
				!cookie.partitionKey &&
				cookie.value === value &&
				cookie.secure === secure &&
				cookie.httpOnly === httpOnly &&
				(sameSite === undefined || sameSite === cookie.sameSite) &&
				(expires === undefined ? cookie.expires === -1 : cookie.expires > 0),
		);
		if (!entry)
			return {
				ok: false,
				error: t("commands.cookies.chromeDidNotStoreCookieRequested"),
			};
		const { value: _value, ...cookie } = entry;
		return json
			? jsonResponse({ origin: origin.origin, ...cookie })
			: {
					ok: true,
					data: t("commands.cookies.setCookieAtExpires", {
						name,
						hostname: origin.hostname,
						path,
						expires: cookie.expires,
					}),
				};
	} catch {
		return { ok: false, error: t("commands.cookies.unableSetCookie") };
	}
}

export async function clearCookies(
	context: BrowserContext,
	page: Page,
	{ url, path, name }: CookieScope & { name?: string },
	json?: boolean,
): Promise<Response> {
	const origin = selectedOrigin(page, url);
	if (!origin)
		return {
			ok: false,
			error: t("commands.cookies.urlMustMatchSelectedTabS"),
		};
	let count = 0;
	try {
		const cookies = (await context.cookies()).filter(
			(cookie) =>
				cookie.domain === origin.hostname &&
				!cookie.partitionKey &&
				(path === undefined || cookie.path === path) &&
				(name === undefined || cookie.name === name),
		);
		if (cookies.length) {
			const cdp = await context.newCDPSession(page);
			try {
				for (const { name, domain, path } of cookies) {
					await cdp.send("Network.deleteCookies", { name, domain, path });
					count++;
				}
			} finally {
				await cdp.detach().catch(() => {});
			}
		}
		return json
			? jsonResponse({
					origin: origin.origin,
					domain: origin.hostname,
					path,
					name,
					count,
				})
			: {
					ok: true,
					data: t("commands.cookies.clearedHostOnlyCookiesPathName", {
						count,
						hostname: origin.hostname,
						path: path ?? "all",
						name: name ?? "all",
					}),
				};
	} catch {
		return {
			ok: false,
			error: t("commands.cookies.cookieClearFailedAfterDeletions", { count }),
		};
	}
}
