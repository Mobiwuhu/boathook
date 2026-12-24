import { describe, expect, mock, test } from "bun:test";
import type { Page } from "playwright";
import {
	handleRunCode,
	prepareScript,
} from "../packages/core/src/commands/run-code.ts";

function fixture() {
	const context = {};
	const title = mock(async () => "Test Page");
	const page = {
		context: () => context,
		title,
		url: () => "https://example.com",
		viewportSize: () => ({ width: 320, height: 568 }),
	} as Page;
	const controller = new AbortController();
	const execute = (code: string) =>
		handleRunCode(
			page,
			{ code, args: ["one"], input: { value: 2 } },
			controller.signal,
		);
	return { execute, title, controller };
}

describe("run-code", () => {
	for (const [code, data] of [
		["await page.title()", "Test Page"],
		["async p => await p.title()", "Test Page"],
		["page.viewportSize()", { width: 320, height: 568 }],
		["page.url()", "https://example.com"],
		["undefined", "undefined"],
		[
			"const n = input.value; return [args[0], n, context === page.context(), signal.aborted]",
			["one", 2, true, false],
		],
	] as const)
		test(code, async () => {
			const { execute } = fixture();
			expect(await execute(code)).toMatchObject({ ok: true, data });
		});
	test("a failed expression runs only once", async () => {
		const { execute, title } = fixture();
		expect(
			await execute(
				"(await page.title(), (() => { throw new SyntaxError('fixture failure') })())",
			),
		).toMatchObject({ ok: false, error: "fixture failure" });
		expect(title).toHaveBeenCalledTimes(1);
	});
	test("a cancelled invocation cannot start inline work", async () => {
		const { execute, controller, title } = fixture();
		controller.abort();
		expect((await execute("page.title()")).ok).toBe(false);
		expect(title).not.toHaveBeenCalled();
	});
	test("requires exactly one source", () => {
		expect(() => prepareScript({}, {})).toThrow(/--filename/);
		expect(() =>
			prepareScript({ code: "page.title()" }, { filename: "check.ts" }),
		).toThrow(/--filename/);
	});
});
