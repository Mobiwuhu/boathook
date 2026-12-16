import { expect, mock, test } from "bun:test";
import type { Page, Response } from "playwright";
import {
	checkRtlLayout,
	checkTranslationKeys,
	compareLocales,
	parseLocale,
	prepareTranslationPattern,
} from "../packages/core/src/commands/i18n.ts";

const url = "https://fixture.test";
const navigationResponse = (status: number) =>
	({
		ok: () => status < 400,
		status: () => status,
		url: () => url,
	}) as Response;

test("validates BCP 47 locale tags and safe translation patterns", () => {
	expect(parseLocale(" FR-ca ")).toBe("fr-CA");
	expect(() => parseLocale("ar,fr")).toThrow("Invalid locale");
	expect(() => parseLocale(" ")).toThrow("Invalid locale");
	expect(() => prepareTranslationPattern("[")).toThrow("Invalid regex pattern");
});

test("HTTP error pages never produce translation or RTL findings", async () => {
	const goto = mock(async () => navigationResponse(404));
	const evaluate = mock();
	const locator = mock();
	const page = {
		goto,
		evaluate,
		locator,
		setExtraHTTPHeaders: mock(async () => {}),
	} as unknown as Page;
	await expect(
		checkTranslationKeys(page, url, prepareTranslationPattern("KEY"), {
			json: true,
		}),
	).rejects.toThrow("HTTP 404");
	await expect(checkRtlLayout(page, url, "ar", { json: true })).rejects.toThrow(
		"HTTP 404",
	);
	expect(evaluate).not.toHaveBeenCalled();
	expect(locator).not.toHaveBeenCalled();
});

test("locale comparison reports failed loads alongside successful readings", async () => {
	const goto = mock(async () => navigationResponse(200));
	goto.mockResolvedValueOnce(navigationResponse(502));
	const headers = mock(async (_headers: Record<string, string>) => {});
	const evaluate = mock(async () => ({
		text: "APP.LABEL APP.LABEL",
		overflows: [],
		isRtl: true,
	}));
	const page = {
		goto,
		evaluate,
		setExtraHTTPHeaders: headers,
	} as unknown as Page;
	const result = await compareLocales(page, url, ["fr", "ar"], { json: true });
	expect(result).toMatchObject({
		ok: false,
		code: "I18N_CHECK_FAILED",
		report: {
			format: "json",
			data: {
				locales: [
					{ locale: "fr", rtlIssues: [expect.stringContaining("HTTP 502")] },
					{ locale: "ar", untranslatedKeys: ["APP.LABEL"], isRtl: true },
				],
			},
		},
	});
	expect(evaluate).toHaveBeenCalledTimes(1);
	expect(headers.mock.calls).toEqual([
		[{ "Accept-Language": "fr" }],
		[{ "Accept-Language": "ar" }],
	]);
});
