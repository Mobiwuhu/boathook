import { compileSafePattern } from "@boathook/plugin-sdk/utilities";
import { requireAttachedRef, targetLocator } from "../browser/refs.ts";
import { type DocumentRoot, requireLiveDocument } from "../browser/tabs.ts";
import type {
	AssertCondition,
	CommandConfig,
	FlowCondition,
} from "../config/schema.ts";
import { interpolateVars, parseVars } from "../flows/variables.ts";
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
	  }
	| { error: string };

export function parseAssertArgs(args: string[]): ParsedAssert {
	if (args.length === 0) {
		return {
			error:
				"Usage: boathook --session NAME assert <type> <args...>\nTypes: visible, not-visible, text-contains, text-not-contains, url-contains, url-pattern, element-text, element-count, permission",
		};
	}

	const subcommand = args[0];

	switch (subcommand) {
		case "visible":
			if (!args[1])
				return {
					error:
						"Usage: boathook --session NAME assert visible <selector|@ref>",
				};
			return { condition: { visible: args[1] } };

		case "not-visible":
			if (!args[1])
				return {
					error:
						"Usage: boathook --session NAME assert not-visible <selector|@ref>",
				};
			return { condition: { notVisible: args[1] } };

		case "text-contains":
			if (!args[1])
				return {
					error: "Usage: boathook --session NAME assert text-contains <text>",
				};
			return { condition: { textContains: args[1] } };

		case "text-not-contains":
			if (!args[1])
				return {
					error:
						"Usage: boathook --session NAME assert text-not-contains <text>",
				};
			return { condition: { textNotContains: args[1] } };

		case "url-contains":
			if (!args[1])
				return {
					error:
						"Usage: boathook --session NAME assert url-contains <substring>",
				};
			return { condition: { urlContains: args[1] } };

		case "url-pattern":
			if (!args[1])
				return {
					error: "Usage: boathook --session NAME assert url-pattern <regex>",
				};
			return { condition: { urlPattern: args[1] } };

		case "element-text":
			if (!args[1] || !args[2])
				return {
					error:
						"Usage: boathook --session NAME assert element-text <selector|@ref> <text>",
				};
			return {
				condition: { elementText: { selector: args[1], contains: args[2] } },
			};

		case "element-count": {
			if (!args[1] || !args[2])
				return {
					error:
						"Usage: boathook --session NAME assert element-count <selector|@ref> <count>",
				};
			const count = Number.parseInt(args[2], 10);
			if (Number.isNaN(count))
				return {
					error: `Invalid count: '${args[2]}'. Must be a number.`,
				};
			return {
				condition: { elementCount: { selector: args[1], count } },
			};
		}

		case "permission": {
			if (!args[1] || !args[2])
				return {
					error:
						"Usage: boathook --session NAME assert permission <name> granted|denied [--var key=value ...]",
				};
			const direction = args[2];
			if (direction !== "granted" && direction !== "denied") {
				return {
					error: `Expected 'granted' or 'denied', got '${direction}'. Usage: boathook --session NAME assert permission <name> granted|denied`,
				};
			}
			const vars = parseVars(args.slice(3));
			return { permission: { name: args[1], direction }, vars };
		}

		default:
			return {
				error: `Unknown assert type: '${subcommand}'. Valid types: visible, not-visible, text-contains, text-not-contains, url-contains, url-pattern, element-text, element-count, permission`,
			};
	}
}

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
	args: string[],
	deadline?: number,
): Promise<Response> {
	const parsed = parseAssertArgs(args);

	if ("error" in parsed) {
		return { ok: false, error: parsed.error };
	}

	// Permission assertion
	if ("permission" in parsed) {
		if (!config?.permissions) {
			return {
				ok: false,
				error: "No permissions defined in the session configuration.",
			};
		}

		const permConfig = config.permissions[parsed.permission.name];
		if (!permConfig) {
			const keys = Object.keys(config.permissions);
			const available = keys.length > 0 ? keys.join(", ") : "(none)";
			return {
				ok: false,
				error: `Unknown permission: '${parsed.permission.name}'. Available: ${available}.`,
			};
		}

		const pageUrl = interpolateVars(permConfig.page, parsed.vars);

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
