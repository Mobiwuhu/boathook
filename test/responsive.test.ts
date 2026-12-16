import { describe, expect, mock, test } from "bun:test";
import {
	formatResponsiveResults,
	handleResponsive,
	parseBreakpoints,
} from "../packages/core/src/commands/responsive.ts";

describe("parseBreakpoints", () => {
	test("parses custom breakpoints", () => {
		const result = parseBreakpoints("320x568,768x1024,1920x1080");
		expect(result).toEqual([
			{ name: "320x568", width: 320, height: 568 },
			{ name: "768x1024", width: 768, height: 1024 },
			{ name: "1920x1080", width: 1920, height: 1080 },
		]);
	});

	test("uses default breakpoints when none are supplied", () => {
		expect(parseBreakpoints().map(({ name }) => name)).toEqual([
			"mobile",
			"tablet",
			"desktop",
			"wide",
		]);
	});

	test("rejects incomplete, zero-sized and repeated breakpoints", () => {
		for (const input of ["", "320x200,invalid", "0x400", "100x200,100X200"])
			expect(() => parseBreakpoints(input)).toThrow();
	});
});

describe("formatResponsiveResults", () => {
	test("formats results with breakpoint info", () => {
		const results = [
			{ name: "mobile", width: 375, height: 667, path: "/tmp/mobile.png" },
			{ name: "desktop", width: 1440, height: 900, path: "/tmp/desktop.png" },
		];
		const output = formatResponsiveResults(results);
		expect(output).toContain("2 breakpoints captured");
		expect(output).toContain("mobile");
		expect(output).toContain("375x667");
		expect(output).toContain("desktop");
		expect(output).toContain("1440x900");
	});
});

describe("handleResponsive", () => {
	test("captures screenshots at default breakpoints", async () => {
		const viewportChanges: { width: number; height: number }[] = [];
		const page = {
			goto: mock(() => Promise.resolve({ ok: () => true })),
			setViewportSize: mock((size: { width: number; height: number }) => {
				viewportChanges.push(size);
				return Promise.resolve();
			}),
			screenshot: mock(() => Promise.resolve()),
		} as never;

		const result = await handleResponsive(page, {
			breakpoints: parseBreakpoints(),
			out: "/tmp/test-responsive",
			url: "https://example.org/",
		});
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data).toContain("4 breakpoints captured");
			expect(result.data).toContain("mobile");
			expect(result.data).toContain("tablet");
			expect(result.data).toContain("desktop");
			expect(result.data).toContain("wide");
		}
		expect(viewportChanges).toHaveLength(4);
	});

	test("uses custom breakpoints", async () => {
		const page = {
			setViewportSize: mock(() => Promise.resolve()),
			goto: mock(() => Promise.resolve({ ok: () => true })),
			screenshot: mock(() => Promise.resolve()),
		} as never;

		const result = await handleResponsive(page, {
			breakpoints: parseBreakpoints("320x568,1920x1080"),
			out: "/tmp/test-responsive",
			url: "https://example.org/",
		});

		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data).toContain("2 breakpoints captured");
		}
	});

	test("navigates to URL when --url provided", async () => {
		const gotoUrls: string[] = [];
		const page = {
			setViewportSize: mock(() => Promise.resolve()),
			goto: mock((url: string) => {
				gotoUrls.push(url);
				return Promise.resolve({ ok: () => true });
			}),
			screenshot: mock(() => Promise.resolve()),
		} as never;

		await handleResponsive(page, {
			breakpoints: parseBreakpoints("375x667"),
			out: "/tmp/test-responsive",
			url: "https://example.com",
		});

		expect(gotoUrls).toHaveLength(1);
		expect(gotoUrls[0]).toBe("https://example.com");
	});

	test("returns JSON when requested", async () => {
		const page = {
			setViewportSize: mock(() => Promise.resolve()),
			goto: mock(() => Promise.resolve({ ok: () => true })),
			screenshot: mock(() => Promise.resolve()),
		} as never;

		const result = await handleResponsive(page, {
			breakpoints: parseBreakpoints("375x667"),
			out: "/tmp/test-responsive",
			url: "https://example.org/",
			json: true,
		});

		expect(result.ok).toBe(true);
		if (result.ok) {
			const parsed = result.data;
			expect(parsed.breakpoints).toHaveLength(1);
			expect(parsed.breakpoints[0].width).toBe(375);
		}
	});

	test("propagates errors without issuing further viewport writes", async () => {
		let viewportRestored = false;
		const page = {
			setViewportSize: mock((size: { width: number; height: number }) => {
				if (size.width === 1440) viewportRestored = true;
				if (size.width === 375)
					return Promise.reject(new Error("Viewport error"));
				return Promise.resolve();
			}),
			screenshot: mock(() => Promise.resolve()),
		} as never;

		const result = await handleResponsive(page, {
			breakpoints: parseBreakpoints("375x667"),
			out: "/tmp/test-responsive",
			url: "https://example.org/",
		});

		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("Viewport error");
		}
		expect(viewportRestored).toBe(false);
	});
});

test("HTTP navigation errors produce no screenshot", async () => {
	const screenshot = mock();
	const page = {
		setViewportSize: async () => {},
		goto: async () => ({
			ok: () => false,
			status: () => 404,
			url: () => "http://fixture.test/missing",
		}),
		screenshot,
	} as never;
	const result = await handleResponsive(page, {
		url: "http://fixture.test/missing",
		breakpoints: parseBreakpoints("320x200"),
		out: "/tmp/test-responsive",
	});
	expect(result).toMatchObject({
		ok: false,
		error: expect.stringContaining("HTTP 404"),
	});
	expect(screenshot).not.toHaveBeenCalled();
});
