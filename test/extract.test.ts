import { describe, expect, mock, test } from "bun:test";
import {
	extractLinks,
	extractMeta,
	extractSelect,
	extractTable,
	formatLinks,
	formatTable,
	prepareLinkFilter,
} from "../packages/core/src/commands/extract.ts";

describe("formatTable", () => {
	test("formats as plain text table", () => {
		const output = formatTable(
			["Name", "Age"],
			[
				["Alice", "30"],
				["Bob", "25"],
			],
			false,
		);
		expect(output).toContain("Name");
		expect(output).toContain("Age");
		expect(output).toContain("Alice");
		expect(output).toContain("30");
		expect(output).toContain("---");
	});

	test("formats as CSV", () => {
		const output = formatTable(
			["Name", "Age"],
			[
				["Alice", "30"],
				["Bob", "25"],
			],
			true,
		);
		expect(output).toBe("Name,Age\nAlice,30\nBob,25");
	});

	test("escapes CSV values with commas", () => {
		const output = formatTable(["Name"], [["Smith, John"]], true);
		expect(output).toContain('"Smith, John"');
	});
});

describe("formatLinks", () => {
	test("formats links list", () => {
		const links = [
			{ href: "https://example.com", text: "Example" },
			{ href: "https://test.com", text: "Test" },
		];
		const output = formatLinks(links);
		expect(output).toContain("2 links found");
		expect(output).toContain("Example");
		expect(output).toContain("https://example.com");
	});

	test("shows message when no links match filter", () => {
		const output = formatLinks([], "nomatch");
		expect(output).toContain("No links matching");
	});

	test("shows message when no links found", () => {
		const output = formatLinks([]);
		expect(output).toContain("No links found");
	});
});

describe("extract", () => {
	test("extract table returns table data", async () => {
		const page = {
			locator: () => ({
				count: async () => 1,
				evaluate: mock(() =>
					Promise.resolve({
						headers: ["Name", "Value"],
						rows: [
							["key1", "val1"],
							["key2", "val2"],
						],
					}),
				),
			}),
		} as never;

		const result = await extractTable(page, "table.data");
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data).toContain("Name");
			expect(result.data).toContain("key1");
			expect(result.data).toContain("val2");
		}
	});

	test("extract table returns JSON when requested", async () => {
		const page = {
			locator: () => ({
				count: async () => 1,
				evaluate: mock(() =>
					Promise.resolve({
						headers: ["Name", "Value"],
						rows: [["key1", "val1"]],
					}),
				),
			}),
		} as never;

		const result = await extractTable(page, "table", { json: true });
		expect(result.ok).toBe(true);
		if (result.ok) {
			const parsed = result.data;
			expect(parsed).toHaveLength(1);
			expect(parsed[0].Name).toBe("key1");
		}
	});

	test("extract table rejects missing or ambiguous elements before reading them", async () => {
		for (const [count, code] of [
			[0, "ELEMENT_NOT_FOUND"],
			[2, "AMBIGUOUS_TARGET"],
		] as const) {
			const page = { locator: () => ({ count: async () => count }) } as never;
			await expect(extractTable(page, "table")).rejects.toMatchObject({ code });
		}
	});

	test("extract table rejects non-table elements and repeated JSON column names", async () => {
		const page = (tableData: object | null) =>
			({
				locator: () => ({
					count: async () => 1,
					evaluate: async () => tableData,
				}),
			}) as never;
		expect(await extractTable(page(null), "#not-table")).toMatchObject({
			ok: false,
			error: expect.stringContaining("Expected an HTML table"),
		});
		expect(
			await extractTable(
				page({ headers: ["Column", "Column"], rows: [["a", "b"]] }),
				"table",
				{ json: true },
			),
		).toMatchObject({
			ok: false,
			error: expect.stringContaining("repeated column names"),
		});
	});

	test("extract links returns links", async () => {
		const page = {
			evaluate: mock(() =>
				Promise.resolve([
					{ href: "https://example.com", text: "Example" },
					{ href: "https://test.com", text: "Test" },
				]),
			),
		} as never;

		const result = await extractLinks(page);
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data).toContain("2 links found");
		}
	});

	test("extract links filters with --filter", async () => {
		const page = {
			evaluate: mock(() =>
				Promise.resolve([
					{ href: "https://example.com", text: "Example" },
					{ href: "https://test.com", text: "Test" },
				]),
			),
		} as never;

		const result = await extractLinks(page, prepareLinkFilter("example"));
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data).toContain("1 link found");
		}
	});

	test("extract meta returns page metadata", async () => {
		const page = {
			evaluate: mock(() =>
				Promise.resolve({
					title: "Test Page",
					canonical: "https://example.com",
					meta: {
						description: "A test page",
						"og:title": "Test",
					},
					openGraph: { title: "Test" },
				}),
			),
		} as never;

		const result = await extractMeta(page);
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data).toContain("Test Page");
			expect(result.data).toContain("Canonical");
			expect(result.data).toContain("description");
		}
	});

	test("extract select returns matching elements", async () => {
		const page = {
			locator: () => ({
				evaluateAll: mock(() =>
					Promise.resolve(["Item 1", "Item 2", "Item 3"]),
				),
			}),
		} as never;

		const result = await extractSelect(page, ".item");
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data).toContain("3 elements found");
			expect(result.data).toContain("Item 1");
		}
	});

	test("extract select returns attribute values with --attr", async () => {
		const page = {
			locator: () => ({
				evaluateAll: mock(() =>
					Promise.resolve([{ value: "/page1" }, { value: "/page2" }]),
				),
			}),
		} as never;

		const result = await extractSelect(page, "a.nav", "href");
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data).toContain("/page1");
			expect(result.data).toContain("/page2");
		}
	});
});
