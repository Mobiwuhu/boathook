import { describe, expect, mock, test } from "bun:test";
import { clearRefs } from "../packages/core/src/browser/refs.ts";
import {
	evaluateAssertCondition,
	type handleAssert,
} from "../packages/core/src/commands/assert.ts";
import { selectBuiltinCommand } from "../packages/core/src/commands/catalog.ts";
import type { CommandConfig } from "../packages/core/src/config/schema.ts";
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
				passed: false,
				reason: "strict mode violation: locator resolved to 2 elements",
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
			reason: expect.stringContaining("Selected frame is detached"),
		});
	});
});

// --- handleAssert tests ---

const PERM_CONFIG = {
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
} satisfies CommandConfig;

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

test.each([
	["visible", ".btn"],
	["not-visible", ".absent"],
	["text-contains", "Welcome back"],
	["text-not-contains", "Error"],
	["url-contains", "/dashboard"],
	["url-pattern", "^https://"],
	["element-text", "h1", "Welcome"],
	["element-count", "li", "5"],
])("runs the declared %s condition against the document", async (...args) => {
	const page = createMockPage({
		visibleSelectors: new Set([".btn"]),
		bodyText: "Welcome back",
		elementTexts: { h1: "Welcome" },
		elementCounts: { li: 5 },
	});
	expect((await runAssert(null, page, args)).ok).toBe(true);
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
	["permission", "Create User", "allow"],
	["permission", "Create User", "granted", "--var", "missing-value"],
])("rejects invalid assert inputs before browser admission: %s", (...args) => {
	expect(prepare(...args)).toMatchObject({
		ok: false,
		code: "INVALID_ARGUMENTS",
	});
});

function runAssert(
	config: CommandConfig | null,
	page: Parameters<typeof handleAssert>[1],
	args: string[],
	variables?: string[],
) {
	const prepared = prepare(
		...args,
		...(variables ?? []).flatMap((value) => ["--var", value]),
	);
	if (!prepared.ok) throw new Error(prepared.error);
	if (!("run" in prepared)) throw Error("Expected a runnable assertion");
	return prepared.run({ config, page, target: () => page } as Parameters<
		typeof prepared.run
	>[0]);
}

describe("handleAssert", () => {
	test("passes for visible assertion when element is visible", async () => {
		const page = createMockPage({ visibleSelectors: new Set([".btn"]) });
		const result = await runAssert(null, page, ["visible", ".btn"]);
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data).toContain("PASS");
			expect(result.data).toContain("visible");
		}
	});

	test("fails for visible assertion with reason in error", async () => {
		const page = createMockPage({ visibleSelectors: new Set() });
		const result = await runAssert(null, page, ["visible", ".btn"]);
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
		const result = await runAssert(configNoPerms, page, [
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
		const result = await runAssert(PERM_CONFIG, page, [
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
		const result = await runAssert(configEmptyPerms, page, [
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
		const result = await runAssert(
			PERM_CONFIG,
			page,
			["permission", "Create User", "granted"],
			["base_url=https://example.com"],
		);
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data).toContain("PASS");
			expect(result.data).toContain("Create User");
			expect(result.data).toContain("granted");
		}
	});

	test("permission variables preserve equals signs and reject inherited keys", async () => {
		const page = createMockPage({
			visibleSelectors: new Set([".admin-panel"]),
		});
		page.goto = mock(async () => null);
		const check = ["permission", "Create User", "granted"];
		const config = {
			permissions: {
				"Create User": {
					...PERM_CONFIG.permissions["Create User"],
					page: "{{base_url}}/admin?role={{ value }}",
				},
			},
		};
		await runAssert(config, page, check, [
			"base_url=https://example.com",
			"value=a=b",
		]);
		expect(page.goto).toHaveBeenCalledWith(
			"https://example.com/admin?role=a=b",
			expect.anything(),
		);
		config.permissions["Create User"].page =
			"https://example.com/{{constructor}}";
		await expect(runAssert(config, page, check)).rejects.toThrow(
			"Missing permission variable 'constructor'.",
		);
		expect(page.goto).toHaveBeenCalledTimes(1);
	});
	test("permission denied assertion fails when condition not met", async () => {
		// "denied" condition is textContains "Access Denied", but the page body has no such text
		const page = createMockPage({ bodyText: "Welcome to Admin" });
		page.goto = mock(async () => null);
		const result = await runAssert(
			PERM_CONFIG,
			page,
			["permission", "Create User", "denied"],
			["base_url=https://example.com"],
		);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("FAIL");
			expect(result.error).toContain("Create User");
			expect(result.error).toContain("denied");
		}
	});
	test("does not navigate with an unresolved permission URL", async () => {
		const page = createMockPage({});
		page.goto = mock(async () => null);
		await expect(
			runAssert(PERM_CONFIG, page, ["permission", "Create User", "granted"]),
		).rejects.toThrow("Missing permission variable 'base_url'.");
		expect(page.goto).not.toHaveBeenCalled();
	});
});
