import { t } from "@boathook/i18n";
import { compileSafePattern } from "@boathook/plugin-sdk/utilities";
import { requireLiveDocument } from "../browser/document.ts";
import { driverOptions } from "../browser/driver.ts";
import {
	attachedTarget,
	targetLocator,
	targetMatches,
	validateMatches,
} from "../browser/refs.ts";
import type { DocumentRoot } from "../browser/tabs.ts";
import { jsonResponse, type Response } from "../ipc/result.ts";

type AssertResult = {
	passed: boolean;
	reason: string;
};

export type AssertCondition =
	| { visible: string }
	| { notVisible: string }
	| { textContains: string }
	| { textNotContains: string }
	| { urlContains: string }
	| { urlPattern: string }
	| { elementText: { selector: string; contains: string } }
	| { elementCount: { selector: string; count: number } };

async function elementVisible(page: DocumentRoot, selector: string) {
	const locator = targetLocator(page, selector);
	const visible = await locator.isVisible();
	if (selector.startsWith("@"))
		validateMatches(page, selector, await locator.count());
	// Playwright can report false when a frame detaches during the visibility query.
	requireLiveDocument(page);
	return visible;
}

async function bodyContains(page: DocumentRoot, text: string) {
	const body = await page.innerText("body", driverOptions());
	requireLiveDocument(page);
	return body.includes(text);
}

export async function evaluateAssertCondition(
	page: DocumentRoot,
	condition: AssertCondition,
): Promise<AssertResult> {
	const fail = (reason: string) => ({ passed: false, reason });
	const pass = { passed: true, reason: "" };
	try {
		if ("visible" in condition)
			return (await elementVisible(page, condition.visible))
				? pass
				: fail(t("commands.assert.elementNotFoundOrNotVisible"));

		if ("notVisible" in condition)
			return (await elementVisible(page, condition.notVisible))
				? fail(t("commands.assert.elementVisibleExpectedNotVisible"))
				: pass;

		if ("textContains" in condition)
			return (await bodyContains(page, condition.textContains))
				? pass
				: fail(
						t("commands.assert.pageTextDoesNotContain", {
							textContains: condition.textContains,
						}),
					);

		if ("textNotContains" in condition)
			return (await bodyContains(page, condition.textNotContains))
				? fail(
						t("commands.assert.pageTextContainsExpectedItNot", {
							textNotContains: condition.textNotContains,
						}),
					)
				: pass;

		if ("urlContains" in condition) {
			const url = page.url();
			return url.includes(condition.urlContains)
				? pass
				: fail(
						t("commands.assert.urlDoesNotContainCurrentUrl", {
							urlContains: condition.urlContains,
							url,
						}),
					);
		}

		if ("urlPattern" in condition) {
			const url = page.url();
			return compileSafePattern(condition.urlPattern).test(url)
				? pass
				: fail(
						t("commands.assert.urlDoesNotMatchPatternCurrent", {
							urlPattern: condition.urlPattern,
							url,
						}),
					);
		}

		if ("elementText" in condition) {
			const { selector, contains } = condition.elementText;
			const locator = await attachedTarget(page, selector);
			const text = await locator.innerText(driverOptions());
			return text.includes(contains)
				? pass
				: fail(
						t("commands.assert.elementTextDoesNotContainGot", {
							selector,
							contains,
							text,
						}),
					);
		}

		if ("elementCount" in condition) {
			const { selector, count: expected } = condition.elementCount;
			const { count } = await targetMatches(page, selector);
			return count === expected
				? pass
				: fail(
						t("commands.assert.elementCountExpected", {
							selector,
							count,
							expected,
						}),
					);
		}
	} catch (error) {
		return fail(error instanceof Error ? error.message : String(error));
	}

	return fail(t("commands.assert.unknownAssertCondition"));
}

function formatConditionLabel(condition: AssertCondition): string {
	if ("visible" in condition) return `visible "${condition.visible}"`;
	if ("notVisible" in condition) return `not-visible "${condition.notVisible}"`;
	if ("textContains" in condition)
		return `text-contains "${condition.textContains}"`;
	if ("textNotContains" in condition)
		return `text-not-contains "${condition.textNotContains}"`;
	if ("urlContains" in condition)
		return `url-contains "${condition.urlContains}"`;
	if ("urlPattern" in condition) return `url-pattern "${condition.urlPattern}"`;
	if ("elementText" in condition)
		return `element-text "${condition.elementText.selector}" "${condition.elementText.contains}"`;
	if ("elementCount" in condition)
		return `element-count "${condition.elementCount.selector}" ${condition.elementCount.count}`;
	return "unknown";
}

export async function handleAssert(
	page: DocumentRoot,
	condition: AssertCondition,
	json = false,
): Promise<Response> {
	const label = formatConditionLabel(condition);
	const result = await evaluateAssertCondition(page, condition);

	if (result.passed) {
		if (json) return jsonResponse({ passed: true, condition });
		return { ok: true, data: t("commands.assert.passed", { label }) };
	}

	return {
		ok: false,
		error: t("commands.assert.fail", { label, reason: result.reason }),
		...(json && { report: jsonResponse({ passed: false, condition }) }),
	};
}
