import { describe, expect, mock, test } from "bun:test";
import { withLanguage } from "@boathook/i18n";
import { clearRefs } from "../packages/core/src/browser/refs.ts";
import { evaluateAssertCondition } from "../packages/core/src/commands/assert.ts";
import { selectBuiltinCommand } from "../packages/core/src/commands/catalog.ts";
import { prepareCli } from "./support/commands.ts";
import { assignRefs } from "./support/refs.ts";

// Mock page for evaluateAssertCondition tests
function createMockPage(opts: {
	url?: string;
	bodyText?: string;
	visibleSelectors?: Set<string>;
	elementTexts?: Record<string, string>;
	elementCounts?: Record<string, number>;
}) {
	const makeLocator = (visible: boolean, text: string, count: number) => ({
		isVisible: mock(async () => visible),
		innerText: mock(async () => text),
		count: mock(async () => count),
	});

	return {
		url: () => opts.url ?? "https://example.com/dashboard",
		innerText: mock(async (selector: string) => {
			if (selector === "body") return opts.bodyText ?? "";
			return "";
		}),
		locator: (selector: string) =>
			makeLocator(
				opts.visibleSelectors?.has(selector) ?? false,
				opts.elementTexts?.[selector] ?? "",
				opts.elementCounts?.[selector] ??
					(selector.startsWith("aria-ref=") ? 1 : 0),
			),
	} as any;
}

describe("evaluateAssertCondition", () => {
	test("visible — passes when element is visible", async () => {
		const page = createMockPage({ visibleSelectors: new Set([".btn"]) });
		const result = await evaluateAssertCondition(page, { visible: ".btn" });
		expect(result.passed).toBe(true);
	});

	test("visible — fails when element not visible", async () => {
		const page = createMockPage({ visibleSelectors: new Set() });
		const result = await evaluateAssertCondition(page, { visible: ".btn" });
		expect(result.passed).toBe(false);
		expect(result.reason).toContain("not found or not visible");
	});

	test("notVisible — passes when element not visible", async () => {
		const page = createMockPage({ visibleSelectors: new Set() });
		const result = await evaluateAssertCondition(page, { notVisible: ".btn" });
		expect(result.passed).toBe(true);
	});

	test("notVisible — fails when element is visible", async () => {
		const page = createMockPage({ visibleSelectors: new Set([".btn"]) });
		const result = await evaluateAssertCondition(page, { notVisible: ".btn" });
		expect(result.passed).toBe(false);
	});

	test("textContains — passes when text present", async () => {
		const page = createMockPage({ bodyText: "Welcome back, user!" });
		const result = await evaluateAssertCondition(page, {
			textContains: "Welcome back",
		});
		expect(result.passed).toBe(true);
	});

	test("textContains — case-sensitive", async () => {
		const page = createMockPage({ bodyText: "welcome BACK" });
		const result = await evaluateAssertCondition(page, {
			textContains: "Welcome back",
		});
		expect(result.passed).toBe(false);
	});

	test("textContains — fails when text absent", async () => {
		const page = createMockPage({ bodyText: "Hello" });
		const result = await evaluateAssertCondition(page, {
			textContains: "Welcome",
		});
		expect(result.passed).toBe(false);
		expect(result.reason).toContain("does not contain");
	});

	test("textNotContains — passes when text absent", async () => {
		const page = createMockPage({ bodyText: "Hello" });
		const result = await evaluateAssertCondition(page, {
			textNotContains: "Error",
		});
		expect(result.passed).toBe(true);
	});

	test("textNotContains — fails when text present", async () => {
		const page = createMockPage({ bodyText: "Error occurred" });
		const result = await evaluateAssertCondition(page, {
			textNotContains: "Error",
		});
		expect(result.passed).toBe(false);
	});

	test("urlContains — passes when URL matches", async () => {
		const page = createMockPage({ url: "https://example.com/dashboard" });
		const result = await evaluateAssertCondition(page, {
			urlContains: "/dashboard",
		});
		expect(result.passed).toBe(true);
	});

	test("urlContains — fails when URL doesn't match", async () => {
		const page = createMockPage({ url: "https://example.com/login" });
		const result = await evaluateAssertCondition(page, {
			urlContains: "/dashboard",
		});
		expect(result.passed).toBe(false);
		expect(result.reason).toContain("/dashboard");
	});

	test("urlPattern — passes when regex matches", async () => {
		const page = createMockPage({ url: "https://example.com/dashboard" });
		const result = await evaluateAssertCondition(page, {
			urlPattern: "^https://.*/(dashboard|home)",
		});
		expect(result.passed).toBe(true);
	});

	test("urlPattern — fails when regex doesn't match", async () => {
		const page = createMockPage({ url: "https://example.com/login" });
		const result = await evaluateAssertCondition(page, {
			urlPattern: "^https://.*/(dashboard|home)",
		});
		expect(result.passed).toBe(false);
	});

	test("elementText — passes when element text matches", async () => {
		const page = createMockPage({ elementTexts: { h1: "Welcome Home" } });
		const result = await evaluateAssertCondition(page, {
			elementText: { selector: "h1", contains: "Welcome" },
		});
		expect(result.passed).toBe(true);
	});

	test("elementText — fails when element text doesn't match", async () => {
		const page = createMockPage({ elementTexts: { h1: "Login" } });
		const result = await evaluateAssertCondition(page, {
			elementText: { selector: "h1", contains: "Welcome" },
		});
		expect(result.passed).toBe(false);
	});

	test("elementCount — passes when count matches", async () => {
		const page = createMockPage({ elementCounts: { li: 5 } });
		const result = await evaluateAssertCondition(page, {
			elementCount: { selector: "li", count: 5 },
		});
		expect(result.passed).toBe(true);
	});

	test("elementCount — fails when count doesn't match", async () => {
		const page = createMockPage({ elementCounts: { li: 5 } });
		const result = await evaluateAssertCondition(page, {
			elementCount: { selector: "li", count: 3 },
		});
		expect(result.passed).toBe(false);
		expect(result.reason).toContain("5");
		expect(result.reason).toContain("3");
	});

	// --- ref support ---

	test("visible — passes when ref element is visible", async () => {
		clearRefs();
		assignRefs([{ role: "button", name: "Submit" }], "default");
		const page = createMockPage({ visibleSelectors: new Set(["aria-ref=e1"]) });
		const result = await evaluateAssertCondition(page, { visible: "@e1" });
		expect(result.passed).toBe(true);
	});

	test("visible — fails when ref element is not visible", async () => {
		clearRefs();
		assignRefs([{ role: "button", name: "Submit" }], "default");
		const page = createMockPage({ visibleSelectors: new Set() });
		const result = await evaluateAssertCondition(page, { visible: "@e1" });
		expect(result.passed).toBe(false);
	});

	test("notVisible — passes when ref element is not visible", async () => {
		clearRefs();
		assignRefs([{ role: "button", name: "Submit" }], "default");
		const page = createMockPage({ visibleSelectors: new Set() });
		const result = await evaluateAssertCondition(page, { notVisible: "@e1" });
		expect(result.passed).toBe(true);
	});

	test("notVisible — fails when ref element is visible", async () => {
		clearRefs();
		assignRefs([{ role: "button", name: "Submit" }], "default");
		const page = createMockPage({ visibleSelectors: new Set(["aria-ref=e1"]) });
		const result = await evaluateAssertCondition(page, { notVisible: "@e1" });
		expect(result.passed).toBe(false);
	});

	test("elementText — passes with ref", async () => {
		clearRefs();
		assignRefs([{ role: "button", name: "Submit" }], "default");
		const page = createMockPage({
			elementTexts: { "aria-ref=e1": "Submit Form" },
		});
		const result = await evaluateAssertCondition(page, {
			elementText: { selector: "@e1", contains: "Submit" },
		});
		expect(result.passed).toBe(true);
	});

	test("elementCount — passes with ref", async () => {
		clearRefs();
		assignRefs(
			[
				{ role: "button", name: "Delete" },
				{ role: "button", name: "Delete" },
			],
			"default",
		);
		const page = createMockPage({ elementCounts: { "aria-ref=e1": 1 } });
		const result = await evaluateAssertCondition(page, {
			elementCount: { selector: "@e1", count: 1 },
		});
		expect(result.passed).toBe(true);
	});

	test("visible — returns error for stale ref", async () => {
		clearRefs();
		assignRefs([{ role: "button", name: "Submit" }], "default");
		const { markStale } = await import("../packages/core/src/browser/refs.ts");
		markStale();
		const page = createMockPage({});
		const result = await evaluateAssertCondition(page, { visible: "@e1" });
		expect(result.passed).toBe(false);
		expect(result.reason).toContain("stale");
	});

	test("visible — returns error for unknown ref", async () => {
		clearRefs();
		assignRefs([{ role: "button", name: "Submit" }], "default");
		const page = createMockPage({});
		const result = await evaluateAssertCondition(page, { visible: "@e99" });
		expect(result.passed).toBe(false);
		expect(result.reason).toContain("Unknown ref");
	});

	test("unknown condition — returns fallback error", async () => {
		const page = createMockPage({});
		// Force an unknown condition by casting an empty object
		const result = await evaluateAssertCondition(page, {} as any);
		expect(result.passed).toBe(false);
		expect(result.reason).toBe("Unknown assert condition.");
	});

	test("assertions preserve locator errors", async () => {
		const failedSelector = async () => {
			throw new Error("strict mode violation: locator resolved to 2 elements");
		};
		const page = {
			...createMockPage({}),
			locator: () => ({
				isVisible: failedSelector,
				innerText: failedSelector,
				count: failedSelector,
			}),
		};
		for (const condition of [
			{ visible: ".ambiguous" },
			{ notVisible: ".ambiguous" },
			{ elementText: { selector: ".ambiguous", contains: "Hello" } },
			{ elementCount: { selector: ".invalid", count: 0 } },
		])
			expect(await evaluateAssertCondition(page, condition)).toEqual({
				actual: null,
				errorCode: "EVALUATION_FAILED",
				passed: false,
				reason: "strict mode violation: locator resolved to 2 elements",
			});
		expect(
			await runAssert(page, ["not-visible", ".ambiguous"], true),
		).toMatchObject({
			ok: false,
			details: { reason: "EVALUATION_FAILED" },
			report: {
				data: {
					selector: ".ambiguous",
					passed: false,
					expected: false,
					actual: null,
				},
			},
		});
	});

	test("missing CSS matches a negative condition, but a gone ref does not", async () => {
		clearRefs();
		try {
			assignRefs([{ role: "button", name: "Removed" }], "default");
			const page = createMockPage({ elementCounts: { "aria-ref=e1": 0 } });
			expect(
				await evaluateAssertCondition(page, { notVisible: "#missing" }),
			).toMatchObject({ passed: true });
			expect(
				await evaluateAssertCondition(page, { notVisible: "@e1" }),
			).toMatchObject({
				passed: false,
				reason: expect.stringContaining("The original node is gone"),
			});
		} finally {
			clearRefs();
		}
	});

	test("detached selected frame does not satisfy negative conditions", async () => {
		const frame = { ...createMockPage({}), isDetached: () => true };
		expect(
			await evaluateAssertCondition(frame, { notVisible: "#node" }),
		).toMatchObject({
			passed: false,
			actual: null,
			errorCode: "FRAME_DETACHED",
			reason: expect.stringContaining("Selected frame is detached"),
		});
	});
});

function prepare(...args: string[]) {
	const match = selectBuiltinCommand("assert", args);
	if (!match) throw Error("Missing assert");
	if (match.failure) return match.failure;
	if (match.definition.scope !== "page")
		throw Error("Expected a page assertion");
	return prepareCli(
		match.definition,
		["assert", ...match.prefix].join(" "),
		match.args,
	);
}

describe("assert command results", () => {
	const url = "https://example.com/dashboard";
	const otherUrl = "http://example.com/login";
	const page = createMockPage({
		url,
		visibleSelectors: new Set([".btn"]),
		bodyText: "Welcome back",
		elementTexts: { h1: "Welcome" },
		elementCounts: { li: 5 },
	});
	const other = createMockPage({
		url: otherUrl,
		visibleSelectors: new Set([".absent"]),
		bodyText: "Error",
		elementTexts: { h1: " Login\n🙂 " },
		elementCounts: { li: 3 },
	});
	for (const [args, fields, match, mismatch] of [
		[["visible", ".btn"], { selector: ".btn", expected: true }, true, false],
		[
			["not-visible", ".absent"],
			{ selector: ".absent", expected: false },
			false,
			true,
		],
		[
			["text-contains", "Welcome back"],
			{ text: "Welcome back", expected: true },
			true,
			false,
		],
		[
			["text-not-contains", "Error"],
			{ text: "Error", expected: false },
			false,
			true,
		],
		[["url-contains", "/dashboard"], { expected: "/dashboard" }, url, otherUrl],
		[["url-pattern", "^https://"], { expected: "^https://" }, url, otherUrl],
		[
			["element-text", "h1", "Welcome"],
			{ selector: "h1", expected: "Welcome" },
			"Welcome",
			" Login\n🙂 ",
		],
		[["element-count", "li", "5"], { selector: "li", expected: 5 }, 5, 3],
	] as const) {
		test(`${args[0]} reports expected and actual values in both languages`, async () => {
			expect((await runAssert(page, args)).ok).toBe(true);
			for (const language of ["en", "zh-CN"]) {
				await withLanguage(language, async () => {
					expect(await runAssert(page, args, true)).toEqual({
						ok: true,
						format: "json",
						data: { passed: true, ...fields, actual: match },
					});
					expect(await runAssert(other, args, true)).toEqual({
						ok: false,
						error: expect.any(String),
						details: { reason: "MISMATCH" },
						report: {
							ok: true,
							format: "json",
							data: { passed: false, ...fields, actual: mismatch },
						},
					});
				});
			}
		});
	}

	test("preserves the requested text without trimming or parsing", async () => {
		const text = " Hello\n🙂 ";
		expect(await runAssert(page, ["text-contains", text], true)).toMatchObject({
			ok: false,
			details: { reason: "MISMATCH" },
			report: { data: { text, passed: false, expected: true, actual: false } },
		});
	});

	test("a stale ref has no observed value even for a negative condition", async () => {
		clearRefs();
		expect(await runAssert(page, ["not-visible", "@e99"], true)).toMatchObject({
			ok: false,
			details: { reason: "STALE_REF" },
			report: {
				data: {
					passed: false,
					selector: "@e99",
					expected: false,
					actual: null,
				},
			},
		});
	});

	test("element-text compares the whole text and limits only the reported value", async () => {
		const prefix = "长".repeat(49_999);
		const longPage = createMockPage({
			elementTexts: { h1: `${prefix}🙂tail` },
		});
		const fields = { selector: "h1", actual: prefix, truncated: true };
		expect(
			await runAssert(longPage, ["element-text", "h1", "tail"], true),
		).toMatchObject({
			ok: true,
			data: { passed: true, expected: "tail", ...fields },
		});
		const failure = await runAssert(
			longPage,
			["element-text", "h1", "absent"],
			true,
		);
		expect(failure).toMatchObject({
			ok: false,
			details: { reason: "MISMATCH" },
			report: { data: { passed: false, expected: "absent", ...fields } },
		});
		if (!failure.ok) expect(failure.error).not.toContain("tail");
	});
});

test.each([
	[],
	["badcmd", "arg"],
	["visible"],
	["element-text", "h1"],
	["element-count", "li", "abc"],
	["visible", ".btn", "extra"],
	["element-count", "li", "2x"],
	["element-count", "li", "2.5"],
	["element-count", "li", "9007199254740992"],
	["element-count", "li", "-1"],
	["url-pattern", "["],
	["visible", ".btn", "--var", "a=b"],
	["permission", "edit", "granted"],
])("rejects invalid assert inputs before browser admission: %s", (...args) => {
	expect(prepare(...args)).toMatchObject({
		ok: false,
		code: "INVALID_ARGUMENTS",
	});
});

function runAssert(
	page: ReturnType<typeof createMockPage>,
	args: readonly string[],
	json = false,
) {
	const prepared = prepare(...args);
	if (!prepared.ok) throw new Error(prepared.error);
	if (!("run" in prepared)) throw Error("Expected a runnable assertion");
	return prepared.run({ target: () => page, request: { json } } as Parameters<
		typeof prepared.run
	>[0]);
}

describe("handleAssert", () => {
	test("passes for visible assertion when element is visible", async () => {
		const page = createMockPage({ visibleSelectors: new Set([".btn"]) });
		const result = await runAssert(page, ["visible", ".btn"]);
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data).toContain("PASS");
			expect(result.data).toContain("visible");
		}
	});

	test("fails for visible assertion with reason in error", async () => {
		const page = createMockPage({ visibleSelectors: new Set() });
		const result = await runAssert(page, ["visible", ".btn"]);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("FAIL");
			expect(result.error).toContain("not found or not visible");
		}
	});
});
