import { t } from "@boathook/i18n";
import {
	errors,
	type Page,
	type Response as PlaywrightResponse,
} from "playwright";
import type { Display } from "../browser/display.ts";
import { driverOptions } from "../browser/driver.ts";
import { jsonResponse, type Response } from "../ipc/result.ts";
import { describeDisplay } from "./viewport.ts";

const DEFAULT_NAVIGATION_MS = 60_000;
const LOAD_WAIT_MS = 5_000;
export const gotoTimeout = { defaultMs: DEFAULT_NAVIGATION_MS + LOAD_WAIT_MS };

// A diagnostic needs a usable document. Interactive goto returns the HTTP
// status to its caller so an error page can still be inspected deliberately.
export async function loadCheckPage(
	page: Page,
	url: string,
	waitUntil: NonNullable<
		Parameters<Page["goto"]>[1]
	>["waitUntil"] = "domcontentloaded",
) {
	const response = await page.goto(url, {
		waitUntil,
		...driverOptions(),
	});
	if (response && !response.ok())
		throw new Error(
			t("commands.goto.httpFrom", {
				status: response.status(),
				url: response.url(),
			}),
		);
	// Playwright returns null for fragment navigation and about:blank.
	if (!response && /^https?:/i.test(url) && !url.includes("#"))
		throw new Error(t("commands.goto.navigationReturnedNoHttpResponse"));
}

// Scratch pages share navigation, viewport and deadline semantics. The caller
// can inspect the loaded document before capturing its image.
export async function loadCapturePage(
	page: Page,
	url: string,
	options: {
		viewport?: { width: number; height: number };
		waitUntil?: Parameters<typeof loadCheckPage>[2];
	},
) {
	const { viewport, waitUntil } = options;
	if (viewport) await page.setViewportSize(viewport);
	await loadCheckPage(page, url, waitUntil);
	return (path: string, fullPage = true) =>
		page.screenshot({ path, fullPage, ...driverOptions() });
}

function trimSnippet(text: string): string {
	return text.replace(/\s+/g, " ").trim().slice(0, 500);
}

function headerValue(
	headers: Record<string, string>,
	name: string,
): string | undefined {
	return headers[name] ?? headers[name.toLowerCase()];
}

async function getBodySnippet(page: Page): Promise<string> {
	try {
		return trimSnippet(
			await page.locator("body").innerText(driverOptions(2_000)),
		);
	} catch {
		return "";
	}
}

function looksLikeCdnAccessBlock(
	status: number,
	headers: Record<string, string>,
	title: string,
	bodySnippet: string,
): boolean {
	if (status !== 403) return false;

	const server = headerValue(headers, "server")?.toLowerCase() ?? "";
	const combined = `${title}\n${bodySnippet}`.toLowerCase();

	return (
		server.includes("akamaighost") ||
		server.includes("akamai") ||
		(combined.includes("access denied") &&
			(combined.includes("edgesuite") || combined.includes("permission")))
	);
}

async function cdnBlockDiagnostic(
	page: Page,
	response: PlaywrightResponse,
	title: string,
): Promise<string | null> {
	const status = response.status();
	const headers = response.headers();
	const bodySnippet = await getBodySnippet(page);

	if (!looksLikeCdnAccessBlock(status, headers, title, bodySnippet)) {
		return null;
	}

	const server = headerValue(headers, "server") ?? "unknown";
	const finalUrl = response.url();
	const lines = [
		t("commands.goto.navigationBlockedByCdnAccessControls", { status }),
		t("commands.goto.url", { url: finalUrl }),
		t("commands.goto.server", { server }),
		t("commands.goto.title", { title: title || t("commands.goto.untitled") }),
	];

	if (bodySnippet) {
		lines.push(t("commands.goto.body", { body: bodySnippet }));
	}

	lines.push(t("commands.goto.tryRealBrowserSessionConfiguredProxy"));

	return lines.join("\n");
}

async function redirectChain(response?: PlaywrightResponse | null) {
	const redirects: { url: string; status: number | null }[] = [];
	let request = response?.request().redirectedFrom();
	while (request) {
		const intermediate = await request.response().catch(() => null);
		redirects.push({
			url: request.url(),
			status: intermediate?.status() ?? null,
		});
		request = request.redirectedFrom();
	}
	return redirects.reverse();
}

export async function handleGoto(
	page: Page,
	url: string,
	display?: Display,
	json?: boolean,
	navigationTimeout = DEFAULT_NAVIGATION_MS,
): Promise<Response> {
	if (!url)
		return { ok: false, error: t("commands.goto.usageSessionNameGotoUrl") };
	function navigationError(
		error: string,
		code = "NAVIGATION_FAILED",
	): Response {
		return {
			ok: false,
			code,
			error: display
				? t("commands.goto.displayAppliedNavigationFailed", {
						value: describeDisplay(display),
						error,
					})
				: error,
		};
	}
	try {
		const navigationResponse = await page.goto(url, {
			waitUntil: "domcontentloaded",
			...driverOptions(navigationTimeout),
		});
		try {
			await page.waitForLoadState("load", driverOptions(LOAD_WAIT_MS));
		} catch (error) {
			// Slow subresources can outlive a usable document.
			if (!(error instanceof errors.TimeoutError)) throw error;
		}

		// Inject stealth patches to fix CreepJS detection.
		// This runs on every navigation since addInitScript only affects new pages.
		try {
			await page.evaluate(() => {
				// Only inject once per page
				if ("__stealthGotoInjected" in window && window.__stealthGotoInjected)
					return;
				Object.assign(window, { __stealthGotoInjected: true });

				// Override getComputedStyle to fix ActiveText
				const originalGetComputedStyle = window.getComputedStyle;
				window.getComputedStyle = function getComputedStyle(
					elem: Element,
					pseudoElt?: string | null,
				) {
					const style = originalGetComputedStyle.call(window, elem, pseudoElt);
					if (elem instanceof HTMLElement) {
						const inlineBg = elem.style.backgroundColor;
						const elemStyle = elem.getAttribute("style");
						if (
							inlineBg.toLowerCase() === "activetext" ||
							elemStyle?.includes("ActiveText")
						) {
							return new Proxy(style, {
								get(target, prop) {
									if (prop === "backgroundColor") {
										return "rgb(0, 0, 0)";
									}
									return Reflect.get(target, prop);
								},
							});
						}
					}
					return style;
				};
			});
		} catch {
			// Injection may fail on some pages (e.g., about:blank)
		}

		const title = await page.title().catch(() => "");
		const finalUrl = page.url();
		const status = navigationResponse?.status() ?? null;
		const redirected = await redirectChain(navigationResponse);
		const receipt = {
			url: finalUrl,
			title,
			status,
			redirects: redirected,
			...(display && { display: describeDisplay(display) }),
		};
		if (navigationResponse && status === 403) {
			const blocked = await cdnBlockDiagnostic(page, navigationResponse, title);
			if (blocked) {
				const error = navigationError(blocked, "HTTP_ACCESS_BLOCKED");
				return error.ok || !json
					? error
					: { ...error, report: jsonResponse(receipt) };
			}
		}
		if (json) return jsonResponse(receipt);
		const lines = [
			display ? `${title} [${describeDisplay(display)}]` : title,
			`URL ${finalUrl}`,
			...(status === null ? [] : [`HTTP ${status}`]),
			...redirected.map((hop) => `Redirect ${hop.status ?? ""} ${hop.url}`),
		];
		return {
			ok: true,
			data: lines.filter(Boolean).join("\n"),
		};
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return navigationError(message);
	}
}
