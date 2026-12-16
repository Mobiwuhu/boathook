import { describe, expect, mock, test } from "bun:test";
import {
	type AccessibilityNode,
	clearRefs,
	markStale,
} from "../packages/core/src/browser/refs.ts";
import { handleClick } from "../packages/core/src/commands/click.ts";
import { pageCommands } from "../packages/core/src/commands/definitions/page.ts";
import { handleFill } from "../packages/core/src/commands/fill.ts";
import { resolveElementTarget } from "../packages/core/src/commands/locator-actions.ts";
import { handlePress } from "../packages/core/src/commands/press.ts";
import { chooseOptions } from "../packages/core/src/commands/select.ts";
import { prepareCli } from "./support/commands.ts";
import { assignRefs } from "./support/refs.ts";

function makeTree(...children: AccessibilityNode[]): AccessibilityNode {
	return { role: "WebArea", name: "Page", children };
}

function mockPage() {
	return {
		keyboard: {
			press: mock((_key: string) => Promise.resolve()),
			up: mock((_key: string) => Promise.resolve()),
		},
		url: mock(() => "https://example.com"),
		waitForURL: mock(async () => {
			throw new Error("timeout");
		}),
		locator: mock((_role: string, _opts?: Record<string, unknown>) => ({
			count: async () => 1,
			nth: mock((_n: number) => ({
				click: mock(() => Promise.resolve()),
				fill: mock(() => Promise.resolve()),
				hover: mock(() => Promise.resolve()),
				selectOption: mock(() => Promise.resolve()),
			})),
			click: mock(() => Promise.resolve()),
			fill: mock(() => Promise.resolve()),
			hover: mock(() => Promise.resolve()),
			selectOption: mock(() => Promise.resolve()),
		})),
	} as never;
}

describe("strict action targets", () => {
	test.each([
		500, 45000,
	])("click, nearest and role actions borrow the remaining %i ms including dialog handoff", async (ms) => {
		const click = mock(async (_options: { timeout: number }) => {});
		const boundingBox = async () => ({ x: 0, y: 0, width: 20, height: 20 });
		const locator = {
			click,
			boundingBox,
			elementHandles: async () => [
				{ click, boundingBox, dispose: async () => {} },
			],
		};
		const target = () => ({
			locator: () => locator,
			getByText: () => locator,
			getByRole: () => locator,
		});
		for (const prepared of [
			prepareCli(pageCommands.click, "click", ["--", "#go"]),
			prepareCli(pageCommands.click, "click", ["--near", "Title", "--", "#go"]),
			prepareCli(pageCommands.find.actions.role, "find role", [
				"button",
				"click",
			]),
		]) {
			if (!prepared.ok) throw new Error(prepared.error);
			const executionDeadline = performance.now() + ms;
			const res = await prepared.run({
				target,
				request: {},
				executionDeadline,
			} as never);
			expect(res.ok).toBe(true);
			const budget = click.mock.calls.at(-1)?.[0].timeout;
			expect(budget).toBeGreaterThanOrEqual(
				Math.max(1, executionDeadline - performance.now() - 251),
			);
			expect(budget).toBeLessThanOrEqual(ms - Math.min(250, ms / 10));
		}
		expect(click).toHaveBeenCalledTimes(3);
	});
	test.each([
		"combobox",
		"button",
	])("clicks a %s only by its original driver identity without force", async (role) => {
		clearRefs();
		assignRefs(makeTree({ role, name: "Submit", children: [] }), "default");
		const click = mock(async () => {});
		const locate = mock(() => ({ count: async () => 1, click }));
		const page = { locator: locate } as never;
		const locator = await resolveElementTarget(page, "@e1");
		const result = await handleClick(page, locator, "@e1");
		expect(result).toEqual({ ok: true, data: "Clicked @e1" });
		expect(locate).toHaveBeenCalledWith("aria-ref=e2");
		expect(click).toHaveBeenCalledWith({ timeout: 30_000 });
	});
	test("rejects unknown, stale and missing references before acting", async () => {
		clearRefs();
		assignRefs(
			makeTree({ role: "textbox", name: "Code", children: [] }),
			"default",
		);
		const page = { locator: () => ({ count: async () => 0 }) } as never;
		await expect(resolveElementTarget(page, "@e2")).rejects.toMatchObject({
			code: "STALE_REF",
			message: expect.stringContaining("Unknown ref"),
		});
		await expect(resolveElementTarget(page, "@e1")).rejects.toMatchObject({
			code: "STALE_REF",
			message: expect.stringContaining("detached or replaced"),
		});
		markStale();
		await expect(resolveElementTarget(page, "@e1")).rejects.toMatchObject({
			code: "STALE_REF",
			message: expect.stringContaining("stale"),
		});
	});
	test.each([
		"",
		"1.2",
		"-1",
		"9007199254740992",
	])("rejects invalid index %s before browser admission", (index) => {
		const result = prepareCli(pageCommands.click, "click", [
			"--index",
			index,
			"--",
			"button",
		]);
		expect(result).toMatchObject({
			ok: false,
			code: "INVALID_ARGUMENTS",
		});
	});
});

describe("fill receipts", () => {
	test.each([
		"",
		"sensitive",
	])("writes exactly once, keeps the actual length and never echoes %s", async (value) => {
		const node = {
			fill: mock(async () => {}),
			evaluate: mock(async () => ({ actualLength: value.length })),
			dispose: mock(async () => {}),
		};
		const response = await handleFill(
			{ elementHandle: async () => node } as never,
			value,
			true,
		);
		expect(node.fill).toHaveBeenCalledTimes(1);
		expect(node.fill).toHaveBeenCalledWith(value, { timeout: 10000 });
		expect(node.dispose).toHaveBeenCalledTimes(1);
		expect(response).toEqual({
			ok: true,
			format: "json",
			data: { requestedLength: value.length, actualLength: value.length },
		});
	});
	test("does not retry a successful fill if readback fails", async () => {
		const node = {
			fill: mock(async () => {}),
			evaluate: async () => {
				throw new Error("sensitive");
			},
			dispose: mock(async () => {}),
		};
		const response = await handleFill(
			{ elementHandle: async () => node } as never,
			"sensitive",
			true,
		);
		expect(node.fill).toHaveBeenCalledTimes(1);
		expect(node.dispose).toHaveBeenCalledTimes(1);
		expect(response).toMatchObject({
			ok: true,
			data: { warning: "value_unverified", actualLength: null },
		});
		expect(JSON.stringify(response)).not.toContain("sensitive");
	});
	test("sanitizes the driver log on failure and releases the field", async () => {
		const node = {
			fill: async () => {
				throw new Error('fill("sensitive")');
			},
			dispose: mock(async () => {}),
		};
		const response = await handleFill(
			{ elementHandle: async () => node } as never,
			"sensitive",
		);
		expect(response.ok).toBe(false);
		expect(JSON.stringify(response)).not.toContain("sensitive");
		expect(node.dispose).toHaveBeenCalledTimes(1);
	});
});

describe("dropdown option identity", () => {
	const option = (value: string | null, label: string, disabled = false) => ({
		label,
		value,
		disabled,
		selected: false,
	});
	const items = [
		option("x", "Same"),
		option("y", "Same"),
		option("Same", "X"),
		option("a", "New  York"),
		option("d", "Disabled", true),
	];
	test("refuses conflicting labels and values", () => {
		expect(() => chooseOptions(items, ["Same"], false)).toThrow("ambiguous");
		expect(() => chooseOptions(items, ["Same"], false, "label")).toThrow(
			"ambiguous",
		);
		expect(chooseOptions(items, ["Same"], false, "value")).toEqual([2]);
	});
	test("labels normalize whitespace but values are case sensitive", () => {
		expect(chooseOptions(items, ["New York"], false)).toEqual([3]);
		expect(() => chooseOptions(items, ["X"], false, "value")).toThrow(
			"option_not_found",
		);
		expect(chooseOptions(items, ["X"], false, "label")).toEqual([2]);
	});
	test("deduplicates values, never distinct valueless options", () => {
		expect(
			chooseOptions([option("x", "A", true), option("x", "A")], ["A"], false),
		).toEqual([1]);
		expect(() =>
			chooseOptions([option(null, "A"), option(null, "A")], ["A"], false),
		).toThrow("ambiguous");
	});
	test("checks every requested choice before applying a multi-select", () => {
		expect(chooseOptions(items, ["x", "x", "y"], true)).toEqual([0, 1]);
		expect(() => chooseOptions(items, ["x", "y"], false)).toThrow(
			"not_multiple",
		);
		expect(() => chooseOptions(items, ["x", "d"], true)).toThrow("disabled");
		expect(() => chooseOptions(items, ["x", "missing"], true)).toThrow(
			"option_not_found",
		);
		expect(() => chooseOptions(items, [], true)).toThrow("Provide an option");
	});
});

describe("handlePress", () => {
	test("presses a single key and returns confirmation", async () => {
		const page = mockPage();

		const result = await handlePress(page, ["Tab"]);

		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data).toContain("Pressed");
			expect(result.data).toContain("Tab");
		}
		expect(page.keyboard.press).toHaveBeenCalledTimes(1);
		expect(page.keyboard.press).toHaveBeenCalledWith("Tab");
	});

	test("presses multiple sequential keys", async () => {
		const page = mockPage();

		const result = await handlePress(page, ["Tab", "Tab", "Tab"]);

		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data).toContain("Tab, Tab, Tab");
		}
		expect(page.keyboard.press).toHaveBeenCalledTimes(3);
	});

	test("presses a key combination", async () => {
		const page = mockPage();

		const result = await handlePress(page, ["Shift+Tab"]);

		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data).toContain("Shift+Tab");
		}
		expect(page.keyboard.press).toHaveBeenCalledWith("Shift+Tab");
		expect(page.keyboard.up).not.toHaveBeenCalled();
	});

	test("releases only the keys dispatched before an unknown chord key", async () => {
		const page = mockPage();
		(page.keyboard.press as ReturnType<typeof mock>).mockRejectedValueOnce(
			new Error('keyboard.press: Unknown key: "Unknown"'),
		);

		expect(
			await handlePress(page, ["Control+Shift+Unknown+Alt", "Tab"]),
		).toEqual({
			ok: false,
			error: 'keyboard.press: Unknown key: "Unknown"',
		});
		expect(page.keyboard.press).toHaveBeenCalledTimes(1);
		expect((page.keyboard.up as ReturnType<typeof mock>).mock.calls).toEqual([
			["Shift"],
			["Control"],
		]);
	});

	test("returns error when no key is provided", async () => {
		const page = mockPage();

		const result = await handlePress(page, []);

		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("Usage");
		}
	});

	test("propagates Playwright errors", async () => {
		const page = mockPage();
		(page.keyboard.press as ReturnType<typeof mock>).mockImplementation(() => {
			throw new Error("keyboard.press: Unknown key: FooBar");
		});

		const result = await handlePress(page, ["FooBar"]);

		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("Unknown key");
		}
	});

	test("detects navigation after key press and includes warning", async () => {
		let currentUrl = "https://example.com/form";
		const page = {
			...mockPage(),
			url: mock(() => currentUrl),
			waitForURL: mock(async () => {
				// Simulate navigation completing during waitForURL
				currentUrl = "https://example.com/submitted";
			}),
		} as never;

		const result = await handlePress(page, ["Enter"]);

		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data).toContain("Pressed Enter");
			expect(result.data).toContain("Navigated to:");
			expect(result.data).toContain("https://example.com/submitted");
		}
	});

	test("does not report navigation when URL is unchanged", async () => {
		const page = mockPage();

		const result = await handlePress(page, ["Tab"]);

		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data).toBe("Pressed Tab");
			expect(result.data).not.toContain("Navigated");
		}
	});
});

describe("hover", () => {
	async function hover(args: string[]) {
		const prepared = prepareCli(pageCommands.hover, "hover", args);
		if (!prepared.ok) return prepared;
		return prepared.run({ target: mockPage, request: {} } as never);
	}
	test.each([
		"@e1",
		"button",
		"#button",
	])("hovers the unique target %s and holds for a requested duration", async (target) => {
		clearRefs();
		assignRefs(
			makeTree({ role: "button", name: "Menu", children: [] }),
			"default",
		);
		const result = await hover([target, "--duration", "1"]);
		expect(result).toMatchObject({
			ok: true,
			data: `Hovered ${target} (held 1ms)`,
		});
	});
	test("does not target a node with an unknown or stale reference", async () => {
		clearRefs();
		assignRefs(
			makeTree({ role: "button", name: "Menu", children: [] }),
			"default",
		);
		expect(await hover(["@e99"])).toMatchObject({
			ok: false,
			code: "STALE_REF",
		});
		markStale();
		expect(await hover(["@e1"])).toMatchObject({
			ok: false,
			code: "STALE_REF",
		});
	});
	test.each([
		[[]],
		[["#x", "--duration", "abc"]],
		[["#x", "--duration", "0"]],
		[["#x", "--duration", "Infinity"]],
	])("rejects invalid inputs %j", async (args) => {
		expect(await hover(args)).toMatchObject({
			ok: false,
			code: "INVALID_ARGUMENTS",
		});
	});
});
