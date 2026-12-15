import { expect, test } from "bun:test";
import {
	commandCall,
	commandOperands,
} from "../../packages/core/src/commands/call.ts";
import { pageCommands } from "../../packages/core/src/commands/definitions/page.ts";

test("find preserves negative indexes and literal flag-like values", () => {
	const action = commandCall(["find", "nth", "-2", ".rows", "text"]);
	expect(action).toEqual({
		command: "find nth",
		input: { index: "-2", selector: ".rows", action: "text" },
	});
	const nth = commandOperands(action);
	expect(nth.args).toEqual(["nth", "--", "-2", ".rows", "text"]);
	expect(
		pageCommands.find.actions.nth.prepare("find nth", nth.args.slice(1)).ok,
	).toBe(true);

	const literal = commandCall([
		"find",
		"label",
		"Email",
		"fill",
		"--exact",
		"--",
		"--value",
	]);
	expect(literal).toEqual({
		command: "find label",
		input: { label: "Email", action: "fill", value: "--value", exact: true },
	});
	const label = commandOperands(literal);
	expect(label.args).toEqual([
		"label",
		"--exact",
		"--",
		"Email",
		"fill",
		"--value",
	]);
	expect(
		pageCommands.find.actions.label.prepare("find label", label.args.slice(1))
			.ok,
	).toBe(true);
	expect(() =>
		commandCall(["find", "label", "Email", "fill", "--value"]),
	).toThrow();
});
