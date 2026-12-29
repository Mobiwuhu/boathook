import { describe, expect, mock, test } from "bun:test";
import { withLanguage } from "@boathook/i18n";
import {
	type AccessibilityNode,
	clearRefs,
	markStale,
} from "../packages/core/src/browser/refs.ts";
import { handleA11y } from "../packages/core/src/commands/a11y/handler.ts";
import { diagnosticsCommands } from "../packages/core/src/commands/definitions/diagnostics.ts";
import { assignRefs } from "./support/refs.ts";

function makeTree(...children: AccessibilityNode[]): AccessibilityNode {
	return { role: "WebArea", name: "Page", children };
}

// AxeBuilder mock factory
function createMockAxeBuilder(
	violations: unknown[] = [],
	incomplete: unknown[] = [],
) {
	const instance = {
		setLegacyMode: mock(() => instance),
		withTags: mock((_tags: string[]) => instance),
		include: mock((_selector: string) => instance),
		exclude: mock((_selector: string) => instance),
		analyze: mock(() => Promise.resolve({ violations, incomplete })),
	};
	return {
		instance,
		constructor: mock(() => instance),
	};
}

// Sample violation fixture
function sampleViolation(overrides: Record<string, unknown> = {}) {
	return {
		id: "color-contrast",
		impact: "serious",
		description: "Elements must have sufficient colour contrast",
		help: "Ensure foreground and background colours meet WCAG 2 AA minimum contrast ratio thresholds",
		helpUrl: "https://dequeuniversity.com/rules/axe/4.10/color-contrast",
		nodes: [
			{
				html: '<p style="color: #aaa">Low contrast</p>',
				target: ["p"],
				failureSummary:
					"Fix the following: Element has insufficient colour contrast",
			},
		],
		...overrides,
	};
}

describe("handleA11y", () => {
	test("reports violations grouped by impact", async () => {
		const criticalViolation = sampleViolation({
			id: "image-alt",
			impact: "critical",
			description: "Images must have alternate text",
			help: "Ensure every image has an alt attribute",
			nodes: [
				{
					html: '<img src="logo.png">',
					target: ["img"],
					failureSummary: "Fix: add alt text",
				},
			],
		});
		const seriousViolation = sampleViolation();

		const axe = createMockAxeBuilder([criticalViolation, seriousViolation]);
		const page = {} as never;

		const result = await handleA11y(page, {}, axe.constructor);
		expect(axe.instance.setLegacyMode).toHaveBeenCalledTimes(1);

		expect(result.ok).toBe(true);
		if (result.ok) {
			// Critical should appear before serious
			const critIdx = result.data.indexOf("CRITICAL");
			const seriousIdx = result.data.indexOf("SERIOUS");
			expect(critIdx).toBeLessThan(seriousIdx);
			expect(result.data).toContain("image-alt");
			expect(result.data).toContain("color-contrast");
			expect(result.data).toContain("2 violations");
		}
	});

	test("reports no violations as pass", async () => {
		const axe = createMockAxeBuilder([]);
		const page = {} as never;

		const result = await handleA11y(page, {}, axe.constructor);

		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data).toContain("No accessibility violations");
			expect(result.data).toContain("Cross-origin iframes are not checked");
		}
	});

	test.each([
		["en", "Cross-origin iframes are not checked"],
		["zh-CN", "不检查跨域 iframe"],
	] as const)("reports scan coverage in %s", async (language, warning) => {
		const axe = createMockAxeBuilder();
		const text = await withLanguage(language, () =>
			handleA11y({} as never, {}, axe.constructor),
		);
		expect(text.ok && text.data).toContain(warning);
		const json = await withLanguage(language, () =>
			handleA11y({} as never, {}, axe.constructor, { json: true }),
		);
		expect(json.ok && json.data.coverage).toEqual({
			crossOriginFrames: "not-checked",
		});
	});

	test.each([
		["wcag2a", ["wcag2a"]],
		["wcag2aa", ["wcag2a", "wcag2aa"]],
		["wcag21a", ["wcag2a", "wcag21a"]],
		["wcag21aa", ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]],
		["wcag22aa", ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]],
		["best-practice", ["best-practice"]],
	] as const)("standard %s includes the applicable lower levels", async (standard, tags) => {
		const axe = createMockAxeBuilder();
		await handleA11y({} as never, { standard }, axe.constructor);
		expect(axe.instance.withTags).toHaveBeenCalledWith(tags);
	});

	test("returns JSON when json option is true", async () => {
		const violation = sampleViolation();
		const axe = createMockAxeBuilder([violation]);
		const page = {} as never;

		const result = await handleA11y(page, {}, axe.constructor, {
			json: true,
		});

		expect(result.ok).toBe(true);
		if (result.ok) {
			const parsed = result.data;
			expect(parsed.violations).toHaveLength(1);
			expect(parsed.violations[0].id).toBe("color-contrast");
			expect(parsed.violations[0]).toMatchObject({
				nodeCount: 1,
				nodes: [
					{
						target: ["p"],
						html: '<p style="color: #aaa">Low contrast</p>',
						failureSummary:
							"Fix the following: Element has insufficient colour contrast",
					},
				],
			});
			expect(parsed.incomplete).toEqual([]);
			expect(parsed.summary.total).toBe(1);
		}
	});

	test("returns manual review separately with structured cross-frame targets", async () => {
		const pending = sampleViolation({
			nodes: [
				{
					target: ["iframe", ["host", "button"]],
					html: "<button>?</button>",
					failureSummary: "Check manually",
				},
			],
		});
		const axe = createMockAxeBuilder([], [pending]);
		const json = await handleA11y({} as never, {}, axe.constructor, {
			json: true,
		});
		expect(json).toMatchObject({
			ok: true,
			data: {
				coverage: { crossOriginFrames: "not-checked" },
				violations: [],
				summary: { total: 0, incomplete: 1 },
				incomplete: [
					{
						id: "color-contrast",
						nodeCount: 1,
						nodes: [
							{
								target: ["iframe", ["host", "button"]],
								failureSummary: "Check manually",
							},
						],
					},
				],
			},
		});
		for (const [language, message] of [
			["en", "manual review"],
			["zh-CN", "人工检查"],
		] as const) {
			const text = await withLanguage(language, () =>
				handleA11y({} as never, {}, axe.constructor),
			);
			expect(text.ok && text.data).toContain(message);
			expect(text.ok && text.data).toContain("Check manually");
		}
	});

	test("a11y audit is the only a11y action and runs on the selected tab", () => {
		expect(Object.keys(diagnosticsCommands.a11y.actions)).toEqual(["audit"]);
		expect(diagnosticsCommands.a11y.actions.audit).toMatchObject({
			scope: "page",
			behavior: { effect: "read" },
		});
	});

	test("returns JSON with no violations", async () => {
		const axe = createMockAxeBuilder([]);
		const page = {} as never;

		const result = await handleA11y(page, {}, axe.constructor, {
			json: true,
		});

		expect(result.ok).toBe(true);
		if (result.ok) {
			const parsed = result.data;
			expect(parsed.violations).toHaveLength(0);
			expect(parsed.summary.total).toBe(0);
		}
	});

	test("scopes audit to @ref element", async () => {
		clearRefs();
		assignRefs(
			makeTree({ role: "button", name: "Submit", children: [] }),
			"default",
		);

		const axe = createMockAxeBuilder([]);
		const page = {
			locator: mock((_role: string, _opts?: Record<string, unknown>) => ({
				nth: mock(() => ({
					evaluate: mock((_fn: (el: Element) => unknown) => {
						return Promise.resolve("main > button.submit");
					}),
				})),
				evaluate: mock((_fn: (el: Element) => unknown) => {
					return Promise.resolve("main > button.submit");
				}),
			})),
		} as never;

		const result = await handleA11y(page, { selector: "@e1" }, axe.constructor);

		expect(result.ok).toBe(true);
		expect(axe.instance.include).toHaveBeenCalledWith("main > button.submit");
	});

	test("returns error for unknown @ref", async () => {
		clearRefs();
		assignRefs(
			makeTree({ role: "button", name: "OK", children: [] }),
			"default",
		);

		const axe = createMockAxeBuilder([]);
		const page = {} as never;

		const result = await handleA11y(
			page,
			{ selector: "@e99" },
			axe.constructor,
		);

		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("Unknown ref");
		}
	});

	test("returns error for stale refs", async () => {
		clearRefs();
		assignRefs(
			makeTree({ role: "button", name: "OK", children: [] }),
			"default",
		);
		markStale();

		const axe = createMockAxeBuilder([]);
		const page = {} as never;

		const result = await handleA11y(page, { selector: "@e1" }, axe.constructor);

		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("stale");
		}
	});

	test("handles multiple violations with same impact", async () => {
		const v1 = sampleViolation({ id: "rule-a", impact: "moderate" });
		const v2 = sampleViolation({ id: "rule-b", impact: "moderate" });
		const axe = createMockAxeBuilder([v1, v2]);
		const page = {} as never;

		const result = await handleA11y(page, {}, axe.constructor);

		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data).toContain("rule-a");
			expect(result.data).toContain("rule-b");
			expect(result.data).toContain("2 violations");
		}
	});

	test("shows element count per violation", async () => {
		const violation = sampleViolation({
			nodes: [
				{
					html: "<p>One</p>",
					target: ["p:nth-child(1)"],
					failureSummary: "Fix",
				},
				{
					html: "<p>Two</p>",
					target: ["p:nth-child(2)"],
					failureSummary: "Fix",
				},
			],
		});
		const axe = createMockAxeBuilder([violation]);
		const page = {} as never;

		const result = await handleA11y(page, {}, axe.constructor);

		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data).toContain("(2)");
		}
	});

	test("combines multiple flags with json option", async () => {
		const axe = createMockAxeBuilder([]);
		const page = {} as never;

		const result = await handleA11y(
			page,
			{ standard: "wcag2aa", selector: ".main", exclude: ".ad" },
			axe.constructor,
			{ json: true },
		);

		expect(axe.instance.withTags).toHaveBeenCalledWith(["wcag2a", "wcag2aa"]);
		expect(axe.instance.include).toHaveBeenCalledWith(".main");
		expect(axe.instance.exclude).toHaveBeenCalledWith(".ad");
		expect(result.ok).toBe(true);
		if (result.ok) {
			const parsed = result.data;
			expect(parsed.violations).toBeDefined();
			expect(parsed.summary).toBeDefined();
		}
	});
});
