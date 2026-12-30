import { describe, expect, mock, test } from "bun:test";
import { BrowserOperations } from "../packages/core/src/browser/operations.ts";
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
import { jsonResponse } from "../packages/core/src/ipc/result.ts";
import { prepareCli } from "./support/commands.ts";
import { assignRefs } from "./support/refs.ts";

function makeTree(...children: AccessibilityNode[]): AccessibilityNode {
	return { role: "WebArea", name: "Page", children };
}

function mockPage() {
	return {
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
		const browser = new BrowserOperations({} as never);
		const click = mock(
			async (_options: { timeout: number; signal: AbortSignal }) => {},
		);
		const boundingBox = async () => ({ x: 0, y: 0, width: 20, height: 20 });
		const locator = {
			click,
			dblclick: click,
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
			prepareCli(pageCommands.dblclick, "dblclick", ["--", "#go"]),
			prepareCli(pageCommands.click, "click", ["--near", "Title", "--", "#go"]),
			prepareCli(pageCommands.find.actions.role, "find role", [
				"button",
				"click",
			]),
		]) {
			if (!prepared.ok) throw new Error(prepared.error);
			const executionDeadline = performance.now() + ms;
			const { res, signal } = await browser.run(
				target() as never,
				{ executionDeadline },
				async (signal) => ({
					signal,
					res: await prepared.run({ target, request: {} } as never),
				}),
			);
			expect(res.ok).toBe(true);
			expect(click.mock.calls.at(-1)?.[0].signal).toBe(signal);
			const budget = click.mock.calls.at(-1)?.[0].timeout;
			expect(budget).toBeGreaterThanOrEqual(
				Math.max(1, executionDeadline - performance.now() - 251),
			);
			expect(budget).toBeLessThanOrEqual(ms - Math.min(250, ms / 10));
		}
		expect(click).toHaveBeenCalledTimes(4);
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
	test("element lookup and fill share the same deadline without a ten-second cap", async () => {
		const runtime = new BrowserOperations({} as never);
		const page = mockPage();
		const calls: { timeout: number; signal?: AbortSignal }[] = [];
		const field = {
			fill: async (_: string, options: (typeof calls)[number]) => {
				calls.push(options);
			},
			evaluate: async () => ({ actualLength: 1 }),
			dispose: async () => {},
		};
		const locator = {
			elementHandle: async (options: (typeof calls)[number]) => {
				calls.push(options);
				return field;
			},
		};
		await runtime.run(
			page,
			{ executionDeadline: performance.now() + 45_000 },
			async (signal) => {
				expect((await handleFill(locator as never, "x")).ok).toBe(true);
				expect(calls).toHaveLength(2);
				for (const options of calls) {
					expect(options.signal).toBe(signal);
					expect(options.timeout).toBeGreaterThan(44_000);
					expect(options.timeout).toBeLessThanOrEqual(44_750);
				}
				expect(calls[1]?.timeout).toBeLessThanOrEqual(calls[0]?.timeout ?? 0);
			},
		);
	});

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
			(data) => jsonResponse(data),
		);
		expect(node.fill).toHaveBeenCalledTimes(1);
		expect(node.fill).toHaveBeenCalledWith(value, { timeout: 30_000 });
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
			(data) => jsonResponse(data),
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
	function mockKeyboard() {
		return {
			press: mock((_key: string) => Promise.resolve()),
			up: mock((_key: string) => Promise.resolve()),
		};
	}

	test.each(["Tab", "Enter"])("returns after dispatching %s", async (key) => {
		const keyboard = mockKeyboard();
		expect(await handlePress(keyboard, [key])).toEqual({
			ok: true,
			data: `Pressed ${key}`,
		});
		expect(keyboard.press.mock.calls).toEqual([[key]]);
	});

	test("presses multiple sequential keys", async () => {
		const keyboard = mockKeyboard();

		const result = await handlePress(keyboard, ["Tab", "ArrowDown", "Enter"]);

		expect(result).toEqual({ ok: true, data: "Pressed Tab, ArrowDown, Enter" });
		expect(keyboard.press.mock.calls).toEqual([
			["Tab"],
			["ArrowDown"],
			["Enter"],
		]);
	});

	test("presses a key combination", async () => {
		const keyboard = mockKeyboard();

		const result = await handlePress(keyboard, ["Shift+Tab"]);

		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data).toContain("Shift+Tab");
		}
		expect(keyboard.press).toHaveBeenCalledWith("Shift+Tab");
		expect(keyboard.up).not.toHaveBeenCalled();
	});

	test("releases only the keys dispatched before an unknown chord key", async () => {
		const keyboard = mockKeyboard();
		keyboard.press.mockRejectedValueOnce(
			new Error('keyboard.press: Unknown key: "Unknown"'),
		);

		expect(
			await handlePress(keyboard, ["Control+Shift+Unknown+Alt", "Tab"]),
		).toEqual({
			ok: false,
			error: 'keyboard.press: Unknown key: "Unknown"',
		});
		expect(keyboard.press).toHaveBeenCalledTimes(1);
		expect(keyboard.up.mock.calls).toEqual([["Shift"], ["Control"]]);
	});

	test("returns error when no key is provided", async () => {
		const keyboard = mockKeyboard();

		const result = await handlePress(keyboard, []);

		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("Usage");
		}
	});

	test("propagates Playwright errors", async () => {
		const keyboard = mockKeyboard();
		keyboard.press.mockImplementation(() => {
			throw new Error("keyboard.press: Unknown key: FooBar");
		});

		const result = await handlePress(keyboard, ["FooBar"]);

		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("Unknown key");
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
