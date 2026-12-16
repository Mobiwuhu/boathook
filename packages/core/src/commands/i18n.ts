import { compileSafePattern } from "@boathook/plugin-sdk/utilities";
import { z } from "incur";
import type { Page } from "playwright";
import { jsonResponse, type Response } from "../ipc/result.ts";
import { browserTimeout } from "../runtime/timeout.ts";

const translationKeys = /[A-Z][A-Z_]+\.[A-Z_]+/g;
type CheckOptions = { deadline?: number; signal?: AbortSignal; json?: boolean };

export const i18nUrl = z.string().refine((value) => {
	const url = URL.parse(value);
	return !!url && /^https?:\/\//i.test(value) && !url.username && !url.password;
}, "Provide an absolute HTTP(S) URL.");

export function parseLocale(locale: string): string {
	try {
		return new Intl.Locale(locale.trim()).toString();
	} catch {
		throw new Error(`Invalid locale: ${JSON.stringify(locale)}.`);
	}
}

export function prepareTranslationPattern(source: string) {
	return { source, regex: new RegExp(compileSafePattern(source).source, "g") };
}

async function loadPage(
	page: Page,
	url: string,
	options: CheckOptions,
	locale?: string,
) {
	options.signal?.throwIfAborted();
	if (locale) await page.setExtraHTTPHeaders({ "Accept-Language": locale });
	const response = await page.goto(url, {
		waitUntil: "domcontentloaded",
		timeout: browserTimeout(options.deadline),
	});
	if (!response) throw new Error("Navigation returned no HTTP response.");
	if (!response.ok())
		throw new Error(`HTTP ${response.status()} from ${response.url()}.`);
}

async function readLayout(page: Page, limit: number, includeText: boolean) {
	return page.evaluate(
		({ limit, includeText }) => {
			const html = document.documentElement;
			const dir = html.getAttribute("dir") ?? "";
			const computedDir = getComputedStyle(html).direction;
			const text = includeText ? document.body.innerText : "";
			const overflows = [];
			for (const element of document.querySelectorAll<HTMLElement>(
				"p, h1, h2, h3, span, a, button, label, li",
			)) {
				if (
					!(element instanceof HTMLElement) ||
					element.scrollWidth <= element.clientWidth + 2
				)
					continue;
				overflows.push({
					element: `${element.tagName.toLowerCase()}: "${element.innerText.slice(0, 40)}"`,
					contentWidth: element.scrollWidth,
					containerWidth: element.clientWidth,
				});
				if (overflows.length >= limit) break;
			}
			return {
				dir,
				computedDir,
				isRtl: computedDir === "rtl",
				overflows,
				text,
			};
		},
		{ limit, includeText },
	);
}

export async function checkTranslationKeys(
	page: Page,
	url: string,
	pattern: ReturnType<typeof prepareTranslationPattern>,
	options: CheckOptions,
): Promise<Response> {
	await loadPage(page, url, options);
	const text = await page
		.locator("body")
		.innerText({ timeout: browserTimeout(options.deadline) });
	const untranslatedKeys = [...new Set(text.match(pattern.regex) ?? [])];
	if (options.json)
		return jsonResponse({
			url,
			pattern: pattern.source,
			untranslatedKeys,
			count: untranslatedKeys.length,
		});
	const data = untranslatedKeys.length
		? [
				`Found ${untranslatedKeys.length} potential untranslated key(s):`,
				...untranslatedKeys.map((key) => `  - ${key}`),
			].join("\n")
		: `No untranslated keys found matching pattern: ${pattern.source}`;
	return { ok: true, data };
}

export async function checkRtlLayout(
	page: Page,
	url: string,
	locale: string,
	options: CheckOptions,
): Promise<Response> {
	await loadPage(page, url, options, locale);
	const { dir, computedDir, isRtl, overflows } = await readLayout(
		page,
		10,
		false,
	);
	if (options.json)
		return jsonResponse({ locale, url, dir, computedDir, isRtl, overflows });
	const lines = [
		`RTL Check (${locale}): ${url}`,
		`  Direction: ${isRtl ? "RTL" : "LTR"} (dir="${dir}", computed="${computedDir}")`,
	];
	if (!isRtl)
		lines.push(`  [WARN] Page direction is not RTL for locale ${locale}`);
	if (overflows.length) {
		lines.push(`  [WARN] ${overflows.length} element(s) with text overflow:`);
		for (const overflow of overflows)
			lines.push(
				`    - ${overflow.element} (${overflow.contentWidth}px content, ${overflow.containerWidth}px container)`,
			);
	} else lines.push("  [PASS] No text overflow detected");
	return { ok: true, data: lines.join("\n") };
}

export async function compareLocales(
	page: Page,
	url: string,
	locales: string[],
	options: CheckOptions,
): Promise<Response> {
	const results = [];
	for (const locale of locales) {
		try {
			await loadPage(page, url, options, locale);
			const { text, overflows, isRtl } = await readLayout(page, 5, true);
			const untranslatedKeys = [...new Set(text.match(translationKeys) ?? [])];
			results.push({
				locale,
				untranslatedKeys,
				overflows,
				isRtl,
				rtlIssues: [],
			});
		} catch (error) {
			options.signal?.throwIfAborted();
			const message = error instanceof Error ? error.message : String(error);
			results.push({
				locale,
				untranslatedKeys: [],
				overflows: [],
				isRtl: false,
				rtlIssues: [message],
			});
		}
	}
	const failed = results.filter((result) => result.rtlIssues.length);
	const lines = [
		`i18n Comparison: ${url}`,
		`Locales: ${locales.join(", ")}`,
		"",
	];
	for (const result of results) {
		lines.push(`Locale: ${result.locale}`);
		if (result.rtlIssues.length)
			lines.push(`  [FAIL] ${result.rtlIssues.join("; ")}`);
		else {
			lines.push(
				result.untranslatedKeys.length
					? `  [FAIL] ${result.untranslatedKeys.length} untranslated key(s): ${result.untranslatedKeys.slice(0, 5).join(", ")}`
					: "  [PASS] No untranslated keys found",
			);
			if (result.overflows.length)
				lines.push(`  [WARN] ${result.overflows.length} text overflow(s)`);
		}
		lines.push("");
	}
	const totalKeys = results.reduce(
		(sum, result) => sum + result.untranslatedKeys.length,
		0,
	);
	const totalOverflows = results.reduce(
		(sum, result) => sum + result.overflows.length,
		0,
	);
	lines.push(
		`Summary: ${totalKeys} untranslated key(s), ${totalOverflows} overflow(s)`,
	);
	const report = options.json
		? jsonResponse({ url, locales: results })
		: { ok: true as const, data: lines.join("\n") };
	if (!failed.length) return report;
	return {
		ok: false,
		code: "I18N_CHECK_FAILED",
		error: `Could not check locale(s): ${failed.map(({ locale }) => locale).join(", ")}.`,
		report,
	};
}
