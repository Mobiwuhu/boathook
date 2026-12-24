import { expect, test } from "bun:test";
import type { Page } from "playwright";
import { BrowserOperations } from "../packages/core/src/browser/operations.ts";
import { inputCommands } from "../packages/core/src/commands/definitions/input.ts";
import { handleKeyboard } from "../packages/core/src/commands/keyboard.ts";
import { MAX_TIMEOUT_MS } from "../packages/core/src/runtime/timeout.ts";
import { prepareCli } from "./support/commands.ts";

test("type delay is expressed in whole non-negative milliseconds", () => {
	const parse = (value: string) =>
		prepareCli(inputCommands.type, "type", [
			"--delay",
			value,
			"--",
			"#field",
			"hello",
		]).ok;
	for (const value of ["0", "45", String(MAX_TIMEOUT_MS)])
		expect(parse(value)).toBe(true);
	for (const value of [
		"",
		"-1",
		"1.5",
		"12ms",
		"1e2",
		"Infinity",
		String(MAX_TIMEOUT_MS + 1),
	]) {
		expect(parse(value)).toBe(false);
	}
});

function keyboardPage() {
	const calls: [string, string][] = [];
	const target = (method: string) => async (text: string) => {
		calls.push([method, text]);
	};
	return {
		calls,
		page: {
			keyboard: {
				type: target("type"),
				press: target("press"),
				insertText: target("insertText"),
			},
		} as unknown as Page,
	};
}

test("keyboard type dispatches one character at a time with actual Enter and Tab", async () => {
	const { page, calls } = keyboardPage();
	await handleKeyboard(page, "type", "A\r\nB\t🙂", {});
	expect(calls).toEqual([
		["type", "A"],
		["press", "Enter"],
		["type", "B"],
		["press", "Tab"],
		["type", "🙂"],
	]);
});

test("keyboard inserttext uses one Unicode insertion without disclosing text", async () => {
	const { page, calls } = keyboardPage();
	const result = await handleKeyboard(page, "inserttext", "中🙂", {
		json: true,
	});
	expect(calls).toEqual([["insertText", "中🙂"]]);
	expect(result).toEqual({
		ok: true,
		format: "json",
		data: { requestedLength: 3 },
	});
});

test("an already expired keyboard operation sends no input", async () => {
	const { page, calls } = keyboardPage();
	await expect(
		new BrowserOperations({} as never).run(
			page,
			{ executionDeadline: performance.now() - 1 },
			() => handleKeyboard(page, "type", "abc", {}),
		),
	).rejects.toThrow("time remaining");
	expect(calls).toEqual([]);
});
