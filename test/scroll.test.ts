import { describe, expect, mock, test } from "bun:test";
import { BrowserOperations } from "../packages/core/src/browser/operations.ts";
import { clearRefs, markStale } from "../packages/core/src/browser/refs.ts";
import type { DocumentRoot } from "../packages/core/src/browser/tabs.ts";
import {
	handleScroll,
	handleScrollIntoView,
	parseScroll,
} from "../packages/core/src/commands/scroll.ts";
import { assignRefs } from "./support/refs.ts";

describe("scroll input", () => {
	test("parses directions and CSS-pixel distances", () => {
		expect(parseScroll("down", "300")).toEqual({
			kind: "relative",
			horizontal: 0,
			vertical: 1,
			amount: 300,
		});
		expect(parseScroll("up", "5.5")).toEqual({
			kind: "relative",
			horizontal: 0,
			vertical: -1,
			amount: 5.5,
		});
		expect(parseScroll("right", "0")).toEqual({
			kind: "relative",
			horizontal: 1,
			vertical: 0,
			amount: 0,
		});
		expect(parseScroll("left", "45")).toEqual({
			kind: "relative",
			horizontal: -1,
			vertical: 0,
			amount: 45,
		});
	});

	test("keeps a viewport for explicit up/down and uses 300 for new forms", () => {
		expect(parseScroll("down")).toHaveProperty("amount", undefined);
		expect(parseScroll("up")).toHaveProperty("amount", undefined);
		expect(parseScroll()).toHaveProperty("amount", 300);
		expect(parseScroll("right")).toHaveProperty("amount", 300);
		expect(parseScroll("up", undefined, "#pane")).toHaveProperty("amount", 300);
	});

	test("preserves coordinates and top/bottom", () => {
		expect(parseScroll("-20.5", "450")).toEqual({
			kind: "coordinates",
			x: -20.5,
			y: 450,
		});
		expect(parseScroll("top")).toEqual({ kind: "top" });
		expect(parseScroll("bottom")).toEqual({ kind: "bottom" });
	});

	test("rejects malformed destinations, distances and conflicts", () => {
		for (const [target, value] of [
			["down", "-1"],
			["right", "NaN"],
			["left", "Infinity"],
			["up", ""],
			["top", "30"],
			["bottom", "1"],
			["30"],
			["", "50"],
			["-Infinity", "50"],
			["30", "hi"],
			["sideways", "1"],
		])
			expect(() => parseScroll(target, value)).toThrow();
		expect(() => parseScroll("@e1")).toThrow("scrollintoview");
		expect(() => parseScroll("top", undefined, "#pane")).toThrow("--selector");
		expect(() => parseScroll("1", "2", "#pane")).toThrow("--selector");
	});
});

function mockPage() {
	const movement = { scrolled: false, x: 0, y: 0, atBoundary: true };
	const evaluate = mock((..._args: unknown[]) => Promise.resolve(movement));
	const scrollIntoViewIfNeeded = mock((..._args: unknown[]) =>
		Promise.resolve(),
	);
	const locator = mock((_target: string) => ({
		count: async () => 1,

		evaluate,
		scrollIntoViewIfNeeded,
	}));
	return {
		page: { locator } as unknown as DocumentRoot,
		locator,
		evaluate,
		scrollIntoViewIfNeeded,
		movement,
	};
}

test("scroll selects one surface and returns the measured result", async () => {
	const { page, locator, evaluate, movement } = mockPage();
	const operation = parseScroll("right", "90", "#pane");
	expect(
		await handleScroll(page, operation, { selector: "#pane", json: true }),
	).toEqual({ ok: true, format: "json", data: movement });
	expect(locator.mock.calls).toEqual([["#pane"]]);
	expect(evaluate.mock.calls[0]?.[1]).toEqual({
		operation,
		useDocument: false,
	});

	await handleScroll(page, operation);
	expect(locator.mock.calls[1]).toEqual([":root"]);
	expect(evaluate.mock.calls[1]?.[1]).toEqual({ operation, useDocument: true });
});

test("scrollintoview resolves a snapshot ref and passes the remaining budget", async () => {
	clearRefs();
	assignRefs(
		{
			role: "WebArea",
			name: "Page",
			children: [{ role: "button", name: "Submit", children: [] }],
		},
		"default",
	);
	const { page, locator, scrollIntoViewIfNeeded } = mockPage();
	try {
		expect(
			await new BrowserOperations({} as never).run(
				page as never,
				{ executionDeadline: performance.now() + 1000 },
				() => handleScrollIntoView(page, "@e1", { json: true }),
			),
		).toEqual({ ok: true, format: "json", data: { scrolled: "@e1" } });
		expect(locator.mock.calls[0]?.[0]).toStartWith("aria-ref=");
		const timeout = (
			scrollIntoViewIfNeeded.mock.calls[0]?.[0] as { timeout: number }
		).timeout;
		expect(timeout).toBeGreaterThan(0);
		expect(timeout).toBeLessThan(1000);
		await expect(handleScrollIntoView(page, "@e999")).rejects.toMatchObject({
			code: "STALE_REF",
			message: expect.stringContaining("Unknown ref"),
		});
		markStale();
		await expect(handleScrollIntoView(page, "@e1")).rejects.toMatchObject({
			code: "STALE_REF",
			message: expect.stringContaining("stale"),
		});
	} finally {
		clearRefs();
	}
});
