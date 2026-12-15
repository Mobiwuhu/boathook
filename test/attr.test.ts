import { beforeEach, describe, expect, mock, test } from "bun:test";
import { clearRefs, markStale } from "../packages/core/src/browser/refs.ts";
import { handleAttr } from "../packages/core/src/commands/attr.ts";
import { domCommands } from "../packages/core/src/commands/definitions/dom.ts";
import { readField } from "../packages/core/src/commands/dom-read.ts";
import { assignRefs } from "./support/refs.ts";

function field(result: { value: string | null; redacted?: boolean } | null) {
	const evaluateAll = mock(async () => [result]);
	return { evaluateAll } as never;
}

describe("get attr and get value", () => {
	test("preserve missing, empty and non-empty attributes in JSON", async () => {
		for (const value of [null, "", "/home"]) {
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
	test("requires exactly one selector and one attribute name", () => {
		const action = domCommands.get.actions.attr;
		if (!action) throw new Error("Missing get attr definition");
		for (const args of [["#link"], ["#link", "href", "more"], ["#link", ""]]) {
			expect(action.prepare("get attr", args)).toMatchObject({ ok: false });
		}
		expect(action.prepare("get attr", ["attr", "value"])).not.toMatchObject({
			ok: false,
		});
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
			locator: mock(() => field({ value: "href=/edit/2\nclass=nav-link" })),
		};
		expect(await handleAttr(page as never, ["@e2"])).toEqual({
			ok: true,
			data: "href=/edit/2\nclass=nav-link",
		});
		expect(page.locator).toHaveBeenCalledTimes(1);
	});
	test("explains an empty attribute list", async () => {
		const page = { locator: () => field({ value: "" }) } as never;
		expect(await handleAttr(page, ["@e1"])).toMatchObject({
			ok: true,
			data: "@e1 has no attributes",
		});
	});
	test("rejects invalid input before accessing the document", async () => {
		const page = {} as never;
		for (const args of [[], ["e1"], ["@e1", "href"]])
			expect((await handleAttr(page, args)).ok).toBe(false);
		expect(await handleAttr(page, ["@e99"])).toMatchObject({
			ok: false,
			error: expect.stringContaining("Unknown ref"),
		});
		markStale();
		expect(await handleAttr(page, ["@e1"])).toMatchObject({
			ok: false,
			error: expect.stringContaining("stale"),
		});
	});
});
