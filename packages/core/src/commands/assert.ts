import { t } from "@boathook/i18n";
import { compileSafePattern } from "@boathook/plugin-sdk/utilities";
import { requireLiveDocument } from "../browser/document.ts";
import {
	attachedTarget,
	targetLocator,
	targetMatches,
	validateMatches,
} from "../browser/refs.ts";
import type { DocumentRoot } from "../browser/tabs.ts";
import type {
	AssertCondition,
	CommandConfig,
	FlowCondition,
} from "../config/schema.ts";
import { interpolateVars } from "../flows/variables.ts";
import type { Response } from "../ipc/protocol.ts";
import { browserTimeout } from "../runtime/timeout.ts";

export type AssertResult = {
	passed: boolean;
	reason: string;
};

export type ParsedAssert =
	| { condition: AssertCondition }
	| {
			permission: { name: string; direction: "granted" | "denied" };
			vars: Record<string, string>;
	  };

async function elementVisible(page: DocumentRoot, selector: string) {
	const locator = targetLocator(page, selector);
	const visible = await locator.isVisible();
	if (selector.startsWith("@"))
		validateMatches(page, selector, await locator.count());
	// Playwright can report false when a frame detaches during the visibility query.
	requireLiveDocument(page);
	return visible;
}

async function bodyContains(
	page: DocumentRoot,
	text: string,
	deadline?: number,
) {
	const body = await page.innerText("body", {
		timeout: browserTimeout(deadline),
	});
	requireLiveDocument(page);
	return body.includes(text);
}

export async function evaluateFlowCondition(
	page: DocumentRoot,
	condition: FlowCondition,
	deadline?: number,
): Promise<boolean> {
	if ("urlContains" in condition)
		return page.url().includes(condition.urlContains);
	if ("urlPattern" in condition)
		return compileSafePattern(condition.urlPattern).test(page.url());
	if ("textVisible" in condition)
		return bodyContains(page, condition.textVisible, deadline);
	if ("elementVisible" in condition)
		return elementVisible(page, condition.elementVisible);
	if ("elementNotVisible" in condition)
		return !(await elementVisible(page, condition.elementNotVisible));
	return false;
}

export async function evaluateAssertCondition(
	page: DocumentRoot,
	condition: AssertCondition,
	deadline?: number,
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
			return (await bodyContains(page, condition.textContains, deadline))
				? pass
				: fail(
						t("commands.assert.pageTextDoesNotContain", {
							textContains: condition.textContains,
						}),
					);

		if ("textNotContains" in condition)
			return (await bodyContains(page, condition.textNotContains, deadline))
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
			const text = await locator.innerText({
				timeout: browserTimeout(deadline),
			});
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
	config: CommandConfig | null,
	page: DocumentRoot,
	parsed: ParsedAssert,
	deadline?: number,
): Promise<Response> {
	// Permission assertion
	if ("permission" in parsed) {
		if (!config?.permissions) {
			return {
				ok: false,
				error: t("commands.assert.noPermissionsDefinedInSessionConfiguration"),
			};
		}

		const permConfig = Object.hasOwn(config.permissions, parsed.permission.name)
			? config.permissions[parsed.permission.name]
			: undefined;
		if (!permConfig) {
			const keys = Object.keys(config.permissions);
			const available = keys.length > 0 ? keys.join(", ") : "(none)";
			return {
				ok: false,
				error: t("commands.assert.unknownPermissionAvailable", {
					name: parsed.permission.name,
					available,
				}),
			};
		}

		const pageUrl = interpolateVars(permConfig.page, parsed.vars, (key) => {
			throw new Error(t("commands.assert.missingPermissionVariable", { key }));
		});

		try {
			await page.goto(pageUrl, {
				waitUntil: "domcontentloaded",
				timeout: browserTimeout(deadline),
			});
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			return {
				ok: false,
				error: t("commands.assert.failedNavigate", { pageUrl, message }),
			};
		}

		const condition =
			parsed.permission.direction === "granted"
				? permConfig.granted
				: permConfig.denied;

		const result = await evaluateAssertCondition(page, condition, deadline);
		const condLabel = formatConditionLabel(condition);

		if (result.passed) {
			return {
				ok: true,
				data: t("commands.assert.passPermissionNavigatedAssertionPassed", {
					name: parsed.permission.name,
					direction: parsed.permission.direction,
					pageUrl,
					condLabel,
				}),
			};
		}

		return {
			ok: false,
			error: t("commands.assert.failPermissionNavigatedAssertion", {
				name: parsed.permission.name,
				direction: parsed.permission.direction,
				pageUrl,
				condLabel,
				reason: result.reason,
			}),
		};
	}

	// General assertion
	const condition = parsed.condition;
	const label = formatConditionLabel(condition);
	const result = await evaluateAssertCondition(page, condition, deadline);

	if (result.passed) {
		return { ok: true, data: t("commands.assert.passed", { label }) };
	}

	return {
		ok: false,
		error: t("commands.assert.fail", { label, reason: result.reason }),
	};
}
