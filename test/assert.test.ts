import { describe, expect, mock, test } from "bun:test";
import { clearRefs } from "../packages/core/src/browser/refs.ts";
import {
	evaluateAssertCondition,
	evaluateFlowCondition,
	handleAssert,
	parseAssertArgs,
} from "../packages/core/src/commands/assert.ts";
import type { CommandConfig } from "../packages/core/src/config/schema.ts";
import { assignRefs } from "./support/refs.ts";

describe("parseAssertArgs", () => {
	test("parses visible subcommand", () => {
		const result = parseAssertArgs(["visible", ".btn"]);
		expect(result).toEqual({ condition: { visible: ".btn" } });
	});

	test("parses not-visible subcommand", () => {
		const result = parseAssertArgs(["not-visible", ".btn"]);
		expect(result).toEqual({ condition: { notVisible: ".btn" } });
	});

	test("parses text-contains subcommand", () => {
		const result = parseAssertArgs(["text-contains", "Welcome back"]);
		expect(result).toEqual({ condition: { textContains: "Welcome back" } });
	});

	test("parses text-not-contains subcommand", () => {
		const result = parseAssertArgs(["text-not-contains", "Error"]);
		expect(result).toEqual({ condition: { textNotContains: "Error" } });
	});

	test("parses url-contains subcommand", () => {
		const result = parseAssertArgs(["url-contains", "/dashboard"]);
		expect(result).toEqual({ condition: { urlContains: "/dashboard" } });
	});

	test("parses url-pattern subcommand", () => {
		const result = parseAssertArgs(["url-pattern", "^https://"]);
		expect(result).toEqual({ condition: { urlPattern: "^https://" } });
	});

	test("parses element-text subcommand", () => {
		const result = parseAssertArgs(["element-text", "h1", "Welcome"]);
		expect(result).toEqual({
			condition: { elementText: { selector: "h1", contains: "Welcome" } },
		});
	});

	test("parses element-count subcommand", () => {
		const result = parseAssertArgs(["element-count", "li", "5"]);
		expect(result).toEqual({
			condition: { elementCount: { selector: "li", count: 5 } },
		});
	});

	test("returns error for unknown subcommand", () => {
		const result = parseAssertArgs(["badcmd", "arg"]);
		expect(result).toHaveProperty("error");
		expect((result as { error: string }).error).toContain(
			"Unknown assert type",
		);
	});

	test("returns error for missing arguments", () => {
		const result = parseAssertArgs(["visible"]);
		expect(result).toHaveProperty("error");
	});

	test("returns error for empty args", () => {
		const result = parseAssertArgs([]);
		expect(result).toHaveProperty("error");
	});

	test("parses element-text with missing text arg as error", () => {
		const result = parseAssertArgs(["element-text", "h1"]);
		expect(result).toHaveProperty("error");
	});

	test("parses element-count with non-numeric count as error", () => {
		const result = parseAssertArgs(["element-count", "li", "abc"]);
		expect(result).toHaveProperty("error");
	});

	test("parses permission subcommand", () => {
		const result = parseAssertArgs(["permission", "Create User", "granted"]);
		expect(result).toEqual({
			permission: { name: "Create User", direction: "granted" },
			vars: {},
		});
	});

	test("parses permission subcommand with vars", () => {
		const result = parseAssertArgs([
			"permission",
			"Create User",
			"granted",
			"--var",
			"base_url=https://example.com",
		]);
		expect(result).toEqual({
			permission: { name: "Create User", direction: "granted" },
			vars: { base_url: "https://example.com" },
		});
	});

	test("returns error for invalid permission direction", () => {
		const result = parseAssertArgs(["permission", "Create User", "allow"]);
		expect(result).toHaveProperty("error");
		expect((result as { error: string }).error).toContain("granted");
		expect((result as { error: string }).error).toContain("denied");
	});
});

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

	test("assertions preserve locator errors and negative Flow conditions propagate them", async () => {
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
				passed: false,
				reason: "strict mode violation: locator resolved to 2 elements",
			});
		await expect(
			evaluateFlowCondition(page, { elementNotVisible: ".ambiguous" }),
		).rejects.toThrow("strict mode violation");
	});

	test("missing CSS matches a negative condition, but a gone ref does not", async () => {
		clearRefs();
		try {
			assignRefs([{ role: "button", name: "Removed" }], "default");
			const page = createMockPage({ elementCounts: { "aria-ref=e1": 0 } });
			expect(
				await evaluateFlowCondition(page, { elementNotVisible: "#missing" }),
			).toBe(true);
			await expect(
				evaluateFlowCondition(page, { elementNotVisible: "@e1" }),
			).rejects.toThrow("The original node is gone");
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
		await expect(
			evaluateFlowCondition(frame, { elementNotVisible: "#node" }),
		).rejects.toMatchObject({ code: "FRAME_DETACHED" });
		expect(
			await evaluateAssertCondition(frame, { notVisible: "#node" }),
		).toMatchObject({
			passed: false,
			reason: expect.stringContaining("Selected frame is detached"),
		});
	});
});

// --- handleAssert tests ---

const PERM_CONFIG: CommandConfig = {
	environments: {
		staging: {
			loginUrl: "https://example.com/login",
			userEnvVar: "U",
			passEnvVar: "P",
			successCondition: { urlContains: "/dashboard" },
		},
	},
	permissions: {
		"Create User": {
			page: "{{base_url}}/admin",
			granted: { visible: ".admin-panel" },
			denied: { textContains: "Access Denied" },
		},
	},
};

describe("handleAssert", () => {
	test("returns error for empty args", async () => {
		const page = createMockPage({});
		const result = await handleAssert(null, page, []);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("Usage");
		}
	});

	test("passes for visible assertion when element is visible", async () => {
		const page = createMockPage({ visibleSelectors: new Set([".btn"]) });
		const result = await handleAssert(null, page, ["visible", ".btn"]);
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data).toContain("PASS");
			expect(result.data).toContain("visible");
		}
	});

	test("fails for visible assertion with reason in error", async () => {
		const page = createMockPage({ visibleSelectors: new Set() });
		const result = await handleAssert(null, page, ["visible", ".btn"]);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("FAIL");
			expect(result.error).toContain("not found or not visible");
		}
	});

	test("permission assertion with no config.permissions returns error", async () => {
		const page = createMockPage({});
		const configNoPerms: CommandConfig = {
			environments: PERM_CONFIG.environments,
		};
		const result = await handleAssert(configNoPerms, page, [
			"permission",
			"Create User",
			"granted",
		]);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("No permissions defined");
		}
	});

	test("permission assertion with unknown permission name returns error", async () => {
		const page = createMockPage({});
		const result = await handleAssert(PERM_CONFIG, page, [
			"permission",
			"Delete User",
			"granted",
		]);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("Unknown permission");
			expect(result.error).toContain("Create User");
		}
	});

	test("shows '(none)' when permissions object is empty", async () => {
		const page = createMockPage({});
		const configEmptyPerms: CommandConfig = {
			environments: PERM_CONFIG.environments,
			permissions: {},
		};
		const result = await handleAssert(configEmptyPerms, page, [
			"permission",
			"Nonexistent",
			"granted",
		]);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("(none)");
			expect(result.error).not.toEndWith("Available: .");
		}
	});

	test("permission granted assertion passes", async () => {
		const page = createMockPage({
			visibleSelectors: new Set([".admin-panel"]),
		});
		// Mock goto for the permission page navigation
		page.goto = mock(async () => null);
		const result = await handleAssert(PERM_CONFIG, page, [
			"permission",
			"Create User",
			"granted",
			"--var",
			"base_url=https://example.com",
		]);
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data).toContain("PASS");
			expect(result.data).toContain("Create User");
			expect(result.data).toContain("granted");
		}
	});

	test("permission denied assertion fails when condition not met", async () => {
		// "denied" condition is textContains "Access Denied", but the page body has no such text
		const page = createMockPage({ bodyText: "Welcome to Admin" });
		page.goto = mock(async () => null);
		const result = await handleAssert(PERM_CONFIG, page, [
			"permission",
			"Create User",
			"denied",
			"--var",
			"base_url=https://example.com",
		]);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("FAIL");
			expect(result.error).toContain("Create User");
			expect(result.error).toContain("denied");
		}
	});
});
