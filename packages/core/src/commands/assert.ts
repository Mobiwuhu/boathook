import { t } from "@boathook/i18n";
import { isCommandError } from "@boathook/plugin-sdk";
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

import { limitContent } from "./text.ts";

type AssertResult = {
	actual: string | boolean | number | null;
	errorCode?: string;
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
	const compare = (
		actual: string | boolean | number,
		passed: boolean,
		reason: () => string,
	): AssertResult => ({ actual, passed, reason: passed ? "" : reason() });
	try {
		if ("visible" in condition || "notVisible" in condition) {
			const positive = "visible" in condition;
			const actual = await elementVisible(
				page,
				positive ? condition.visible : condition.notVisible,
			);
			return compare(actual, actual === positive, () =>
				positive
					? t("commands.assert.elementNotFoundOrNotVisible")
					: t("commands.assert.elementVisibleExpectedNotVisible"),
			);
		}
		if ("textContains" in condition || "textNotContains" in condition) {
			const positive = "textContains" in condition;
			const actual = await bodyContains(
				page,
				positive ? condition.textContains : condition.textNotContains,
			);
			return compare(actual, actual === positive, () =>
				positive
					? t("commands.assert.pageTextDoesNotContain", condition)
					: t("commands.assert.pageTextContainsExpectedItNot", condition),
			);
		}
		if ("urlContains" in condition) {
			const url = page.url();
			return compare(url, url.includes(condition.urlContains), () =>
				t("commands.assert.urlDoesNotContainCurrentUrl", {
					urlContains: condition.urlContains,
					url,
				}),
			);
		}
		if ("urlPattern" in condition) {
			const url = page.url();
			return compare(
				url,
				compileSafePattern(condition.urlPattern).test(url),
				() =>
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
			return compare(text, text.includes(contains), () =>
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
			return compare(count, count === expected, () =>
				t("commands.assert.elementCountExpected", {
					selector,
					count,
					expected,
				}),
			);
		}
	} catch (error) {
		return {
			passed: false,
			actual: null,
			reason: error instanceof Error ? error.message : String(error),
			errorCode: isCommandError(error) ? error.code : "EVALUATION_FAILED",
		};
	}
	return {
		passed: false,
		actual: null,
		reason: t("commands.assert.unknownAssertCondition"),
		errorCode: "INVALID_ARGUMENTS",
	};
}

function expectation(condition: AssertCondition) {
	if ("visible" in condition)
		return { selector: condition.visible, expected: true };
	if ("notVisible" in condition)
		return { selector: condition.notVisible, expected: false };
	if ("textContains" in condition)
		return { text: condition.textContains, expected: true };
	if ("textNotContains" in condition)
		return { text: condition.textNotContains, expected: false };
	if ("urlContains" in condition) return { expected: condition.urlContains };
	if ("urlPattern" in condition) return { expected: condition.urlPattern };
	if ("elementText" in condition)
		return {
			selector: condition.elementText.selector,
			expected: condition.elementText.contains,
		};
	return {
		selector: condition.elementCount.selector,
		expected: condition.elementCount.count,
	};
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
	const { actual, passed, reason, errorCode } = await evaluateAssertCondition(
		page,
		condition,
	);
	if (json) {
		const limited =
			"elementText" in condition && typeof actual === "string"
				? limitContent(actual)
				: undefined;
		const report = jsonResponse({
			passed,
			...expectation(condition),
			actual: limited?.content ?? actual,
			...(limited?.truncated && { truncated: true }),
		});
		return passed
			? report
			: {
					ok: false,
					report,
					error: errorCode ? reason : t("commands.assert.mismatch"),
					details: { reason: errorCode ?? "MISMATCH" },
				};
	}
	const label = formatConditionLabel(condition);
	return passed
		? { ok: true, data: t("commands.assert.passed", { label }) }
		: { ok: false, error: t("commands.assert.fail", { label, reason }) };
}
