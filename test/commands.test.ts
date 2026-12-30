import { describe, expect, mock, test } from "bun:test";
import { errors } from "playwright";
import { handleGoto } from "../packages/core/src/commands/goto.ts";
import { handleText } from "../packages/core/src/commands/text.ts";

/** Minimal mock page object */
function mockPage(overrides: Record<string, unknown> = {}) {
	return {
		goto: mock(() => Promise.resolve()),
		waitForLoadState: mock(async () => {}),
		title: mock(() => Promise.resolve("Example Domain")),
		url: mock(() => "https://example.com"),
		innerText: mock(() => Promise.resolve("Hello World")),
		...overrides,
	};
}

describe("handleGoto", () => {
	test("navigates and returns the page receipt", async () => {
		const page = mockPage();
		const result = await handleGoto(
			page as never,
			"https://example.com",
			undefined,
			{ json: true },
		);
		expect(result).toEqual({
			ok: true,
			format: "json",
			data: {
				title: "Example Domain",
				url: "https://example.com",
				status: null,
				redirects: [],
			},
		});
		expect(page.goto).toHaveBeenCalledWith("https://example.com", {
			waitUntil: "domcontentloaded",
			timeout: 30_000,
		});
	});

	test("keeps the navigation receipt when only the optional load wait times out", async () => {
		const page = mockPage({
			waitForLoadState: mock(async () => {
				throw new errors.TimeoutError("slow image");
			}),
		});
		const result = await handleGoto(page as never, "https://example.com");
		expect(page.waitForLoadState).toHaveBeenCalledTimes(1);
		expect(result.ok).toBe(true);
	});

	test("returns error when URL arg is missing", async () => {
		const page = mockPage();
		const result = await handleGoto(page as never, "");
		expect(result).toEqual({
			ok: false,
			error: "Usage: boathook --session NAME goto <url>",
		});
		expect(page.goto).not.toHaveBeenCalled();
	});

	test("returns error when navigation fails", async () => {
		const page = mockPage({
			goto: mock(() => Promise.reject(new Error("net::ERR_NAME_NOT_RESOLVED"))),
		});
		const result = await handleGoto(page as never, "https://bad.invalid");
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("net::ERR_NAME_NOT_RESOLVED");
		}
	});

	test("returns diagnostic for Akamai access denied pages", async () => {
		const page = mockPage({
			goto: mock(() =>
				Promise.resolve({
					status: () => 403,
					request: () => ({ redirectedFrom: () => null }),
					headers: () => ({ server: "AkamaiGHost" }),
					url: () => "https://www.war.gov/UFO/",
				}),
			),
			title: mock(() => Promise.resolve("Access Denied")),
			locator: mock(() => ({
				innerText: mock(() =>
					Promise.resolve(
						'Access Denied You do not have permission to access "https://www.war.gov/UFO/" on this server.',
					),
				),
			})),
		});

		const result = await handleGoto(page as never, "https://www.war.gov/UFO/");

		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain(
				"Navigation blocked by CDN/access controls",
			);
			expect(result.code).toBe("HTTP_ACCESS_BLOCKED");
			expect(result.error).toContain("Server: AkamaiGHost");
			expect(result.error).toContain("boathook --version");
		}
	});
});

describe("handleText", () => {
	test("returns visible text", async () => {
		const page = mockPage();
		const result = await handleText(page as never);
		expect(result).toEqual({ ok: true, data: "Hello World" });
	});

	test("truncates text exceeding 50,000 characters", async () => {
		const longText = "x".repeat(60_000);
		const page = mockPage({
			innerText: mock(() => Promise.resolve(longText)),
		});
		const result = await handleText(page as never);
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data.length).toBe(50_000);
		}
	});

	test("returns error when innerText fails", async () => {
		const page = mockPage({
			innerText: mock(() => Promise.reject(new Error("Page crashed"))),
		});
		const result = await handleText(page as never);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("Page crashed");
		}
	});
});
