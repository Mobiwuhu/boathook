import { compileSafePattern } from "@boathook/plugin-sdk/utilities";
import { requireAttachedRef, targetLocator } from "../browser/refs.ts";
import { type DocumentRoot, requireLiveDocument } from "../browser/tabs.ts";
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
	if (selector.startsWith("@")) requireAttachedRef(await locator.count());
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
				: fail("Element not found or not visible.");

		if ("notVisible" in condition)
			return (await elementVisible(page, condition.notVisible))
				? fail("Element is visible (expected not visible).")
				: pass;

		if ("textContains" in condition)
			return (await bodyContains(page, condition.textContains, deadline))
				? pass
				: fail(`Page text does not contain "${condition.textContains}".`);

		if ("textNotContains" in condition)
			return (await bodyContains(page, condition.textNotContains, deadline))
				? fail(
						`Page text contains "${condition.textNotContains}" (expected it not to).`,
					)
				: pass;

		if ("urlContains" in condition) {
			const url = page.url();
			return url.includes(condition.urlContains)
				? pass
				: fail(
						`URL does not contain "${condition.urlContains}". Current URL: ${url}`,
					);
		}

		if ("urlPattern" in condition) {
			const url = page.url();
			return compileSafePattern(condition.urlPattern).test(url)
				? pass
				: fail(
						`URL does not match pattern "${condition.urlPattern}". Current URL: ${url}`,
					);
		}

		if ("elementText" in condition) {
			const { selector, contains } = condition.elementText;
			const locator = targetLocator(page, selector);
			if (selector.startsWith("@")) requireAttachedRef(await locator.count());
			const text = await locator.innerText({
				timeout: browserTimeout(deadline),
			});
			return text.includes(contains)
				? pass
				: fail(
						`Element "${selector}" text does not contain "${contains}". Got: "${text}"`,
					);
		}

		if ("elementCount" in condition) {
			const { selector, count: expected } = condition.elementCount;
			const locator = targetLocator(page, selector);
			const count = await locator.count();
			requireLiveDocument(page);
			if (selector.startsWith("@")) requireAttachedRef(count);
			return count === expected
				? pass
				: fail(
						`Element "${selector}" count is ${count}, expected ${expected}.`,
					);
		}
	} catch (error) {
		return fail(error instanceof Error ? error.message : String(error));
	}

	return fail("Unknown assert condition.");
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
				error: "No permissions defined in the session configuration.",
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
				error: `Unknown permission: '${parsed.permission.name}'. Available: ${available}.`,
			};
		}

		const pageUrl = interpolateVars(permConfig.page, parsed.vars, (key) => {
			throw new Error(`Missing permission variable '${key}'.`);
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
				error: `Failed to navigate to ${pageUrl}: ${message}`,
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
				data: `PASS: permission "${parsed.permission.name}" ${parsed.permission.direction}\n  → Navigated to ${pageUrl}\n  → Assertion: ${condLabel} — passed`,
			};
		}

		return {
			ok: false,
			error: `FAIL: permission "${parsed.permission.name}" ${parsed.permission.direction}\n  → Navigated to ${pageUrl}\n  → Assertion: ${condLabel} — ${result.reason}`,
		};
	}

	// General assertion
	const condition = parsed.condition;
	const label = formatConditionLabel(condition);
	const result = await evaluateAssertCondition(page, condition, deadline);

	if (result.passed) {
		return { ok: true, data: `PASS: ${label}` };
	}

	return {
		ok: false,
		error: `FAIL: ${label}\n  → ${result.reason}`,
	};
}
