import type { BrowserContext, Page } from "playwright";
import type { Response } from "../ipc/protocol.ts";
import { jsonResponse } from "../ipc/result.ts";
import { httpOrigin } from "./web-origin.ts";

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
					.join("\n") || "No cookies.",
		};
	} catch {
		return { ok: false, error: "Unable to read cookies." };
	}
}

type CookieScope = { url: string; path?: string };
function selectedOrigin(page: Page, { url, path }: CookieScope): URL {
	const origin = httpOrigin(url);
	const current = URL.parse(page.url());
	if (
		!origin ||
		current?.protocol !== origin.protocol ||
		current.origin !== origin.origin
	) {
		throw new Error(
			"--url must match the selected tab's top-level HTTP(S) origin.",
		);
	}
	if (path !== undefined && (!path.startsWith("/") || /[;\r\n\0]/.test(path))) {
		throw new Error("--path must be an absolute cookie path.");
	}
	return origin;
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
	let origin: URL;
	try {
		origin = selectedOrigin(page, { url, path });
	} catch (error) {
		return { ok: false, error: (error as Error).message };
	}
	if (!name || /[^!#$%&'*+.^_`|~0-9A-Za-z-]/.test(name)) {
		return { ok: false, error: "Invalid cookie name." };
	}
	if (/[^\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]/.test(value)) {
		return { ok: false, error: "Invalid cookie value." };
	}
	if (expires !== undefined && expires <= Date.now() / 1000) {
		return {
			ok: false,
			error: "--expires must be a future Unix time in seconds.",
		};
	}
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
				error:
					"Chrome did not store the cookie with the requested scope and attributes.",
			};
		const { value: _value, ...cookie } = entry;
		return json
			? jsonResponse({ origin: origin.origin, ...cookie })
			: {
					ok: true,
					data: `Set cookie ${name} on ${origin.hostname} at ${path} (expires=${cookie.expires}).`,
				};
	} catch {
		return { ok: false, error: "Unable to set the cookie." };
	}
}

export async function clearCookies(
	context: BrowserContext,
	page: Page,
	{ url, path, name }: CookieScope & { name?: string },
	json?: boolean,
): Promise<Response> {
	let origin: URL;
	try {
		origin = selectedOrigin(page, { url, path });
	} catch (error) {
		return { ok: false, error: (error as Error).message };
	}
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
					data: `Cleared ${count} host-only cookies on ${origin.hostname} (path=${path ?? "all"}, name=${name ?? "all"}).`,
				};
	} catch {
		return {
			ok: false,
			error: `Cookie clear failed after ${count} deletions.`,
		};
	}
}
