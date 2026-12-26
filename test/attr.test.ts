import { beforeEach, describe, expect, mock, test } from "bun:test";
import { clearRefs, markStale } from "../packages/core/src/browser/refs.ts";
import { handleAttr } from "../packages/core/src/commands/attr.ts";
import { pageCommands } from "../packages/core/src/commands/definitions/page.ts";
import { readField } from "../packages/core/src/commands/dom-read.ts";
import { prepareCli } from "./support/commands.ts";
import { assignRefs } from "./support/refs.ts";

function field(
	result:
		| { value: string | null; redacted?: boolean }
		| { attributes: [string, string | null][] }
		| null,
) {
	const evaluateAll = mock(async () => [result]);
	return { count: async () => 1, evaluateAll } as never;
}

describe("attr and get value", () => {
	test("preserve missing, empty and non-empty attributes in JSON", async () => {
		for (const value of [null, "", "/home", "one\ndata-b=two"]) {
			const locator = field({ value });
			expect(await readField(locator, true, "href")).toEqual({
				ok: true,
				format: "json",
				data: { value },
			});
			expect(await readField(locator, false, "href")).toEqual({
				ok: true,
				data: value ?? "null",
			});
		}
	});
	test("redacted fields are distinguishable from absent attributes", async () => {
		const locator = field({ value: null, redacted: true });
		expect(await readField(locator, true)).toMatchObject({
			data: { value: null, redacted: true },
		});
		expect(await readField(locator, false, "value")).toEqual({
			ok: true,
			data: "[redacted]",
		});
		expect((await readField(field(null))).ok).toBe(false);
	});
	test("requires a target and accepts one optional attribute", () => {
		const action = pageCommands.attr;
		for (const args of [[], [""], ["#link", "href", "more"], ["#link", ""]]) {
			expect(prepareCli(action, "attr", args)).toMatchObject({ ok: false });
		}
		for (const args of [["#link"], ["attr", "value"]]) {
			expect(prepareCli(action, "attr", args)).toMatchObject({ ok: true });
		}
	});
});

describe("attr @ref", () => {
	beforeEach(() => {
		clearRefs();
		assignRefs(
			{
				role: "WebArea",
				name: "Page",
				children: [
					{ role: "link", name: "Edit", children: [] },
					{ role: "link", name: "Edit", children: [] },
				],
			},
			"default",
		);
	});
	test("lists all attributes on the referenced node", async () => {
		const page = {
			locator: mock(() =>
				field({
					attributes: [
						["href", "/edit/2"],
						["class", "nav-link"],
					],
				}),
			),
		};
		expect(await handleAttr(page as never, "@e2")).toEqual({
			ok: true,
			data: "href=/edit/2\nclass=nav-link",
		});
		expect(page.locator).toHaveBeenCalledTimes(1);
	});
	test("explains an empty attribute list", async () => {
		const page = { locator: () => field({ attributes: [] }) } as never;
		expect(await handleAttr(page, "@e1")).toMatchObject({
			ok: true,
			data: "@e1 has no attributes",
		});
		expect(await handleAttr(page, "@e1", undefined, true)).toEqual({
			ok: true,
			format: "json",
			data: { attributes: {} },
		});
	});
	test("a newline in one attribute is distinct from two attributes in JSON", async () => {
		for (const attributes of [
			{ "data-a": "one\ndata-b=two" },
			{ "data-a": "one", "data-b": "two" },
		]) {
			const page = {
				locator: () => field({ attributes: Object.entries(attributes) }),
			} as never;
			expect(await handleAttr(page, "@e1")).toEqual({
				ok: true,
				data: "data-a=one\ndata-b=two",
			});
			expect(await handleAttr(page, "@e1", undefined, true)).toEqual({
				ok: true,
				format: "json",
				data: { attributes },
			});
		}
	});
	test("only masked attribute names are listed as redacted", async () => {
		const page = {
			locator: () =>
				field({
					attributes: [
						["value", null],
						["title", "[redacted]"],
						["data-empty", ""],
					],
				}),
		} as never;
		expect(await handleAttr(page, "@e1", undefined, true)).toEqual({
			ok: true,
			format: "json",
			data: {
				attributes: { value: null, title: "[redacted]", "data-empty": "" },
				redacted: ["value"],
			},
		});
		expect(await handleAttr(page, "@e1")).toEqual({
			ok: true,
			data: "value=[redacted]\ntitle=[redacted]\ndata-empty=",
		});
	});
	test("rejects unknown and stale refs before accessing the document", async () => {
		const page = {} as never;
		await expect(handleAttr(page, "@e99")).rejects.toThrow("Unknown ref");
		markStale();
		await expect(handleAttr(page, "@e1")).rejects.toThrow("stale");
	});
});
