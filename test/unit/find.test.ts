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

test("find prepares the action operands and keeps an intentional empty fill value", async () => {
	const { label } = pageCommands.find.actions;
	for (const operands of [
		["Email", "fill"],
		["Email", "click", "extra"],
	]) {
		expect(label.prepare("find label", ["--", ...operands])).toMatchObject({
			ok: false,
			code: "INVALID_ARGUMENTS",
		});
	}
	const action = label.prepare("find label", ["--", "Email", "fill", ""]);
	if (!action.ok) throw new Error(action.error);
	const root = {
		getByLabel: () => ({
			elementHandle: async () => ({
				fill: async (value: string) => expect(value).toBe(""),
				evaluate: async () => ({ actualLength: 0 }),
				dispose: async () => {},
			}),
		}),
	};
	expect(
		await action.run({ target: () => root, request: { json: true } } as never),
	).toMatchObject({
		ok: true,
		data: { requestedLength: 0, actualLength: 0 },
	});
});

test("direct, semantic, and indexed checks share page behavior and receipts", async () => {
	const direct = pageCommands.check.prepare("check", ["--", "#c"]);
	const testid = pageCommands.find.actions.testid.prepare("find testid", [
		"--",
		"box-c",
		"check",
	]);
	const nth = pageCommands.find.actions.nth.prepare("find nth", [
		"--",
		"0",
		"#c",
		"check",
	]);
	const locator = {
		nth: () => locator,
		elementHandle: async () => ({
			isChecked: async () => false,
			isDisabled: async () => false,
			setChecked: async (value: boolean) => expect(value).toBe(true),
			dispose: async () => {},
		}),
	};
	const root = { locator: () => locator, getByTestId: () => locator };
	const context = { target: () => root, request: { json: true } } as never;
	for (const action of [direct, testid, nth]) {
		if (!action.ok) throw new Error(action.error);
		expect(action.behavior).toEqual({ effect: "change", inputUse: "pointer" });
		expect(await action.run(context)).toEqual({
			ok: true,
			format: "json",
			data: { checked: true, changed: true },
		});
	}
});

test("click is the default find action and retains driver strictness details", async () => {
	const direct = pageCommands.click.prepare("click", ["--", ".buttons"]);
	const implicit = pageCommands.find.actions.testid.prepare("find testid", [
		"--",
		"button",
	]);
	const explicit = pageCommands.find.actions.testid.prepare("find testid", [
		"--",
		"button",
		"click",
	]);
	const details =
		"locator.click: Error: strict mode violation: resolved to 2 elements";
	const locator = {
		click: async () => {
			throw new Error(details);
		},
	};
	const root = { locator: () => locator, getByTestId: () => locator };
	const context = { target: () => root, request: {} } as never;
	for (const action of [direct, implicit, explicit]) {
		if (!action.ok) throw new Error(action.error);
		expect(action.behavior).toEqual({
			effect: "activate",
			inputUse: "pointer",
		});
		expect(await action.run(context)).toMatchObject({
			ok: false,
			error: details,
		});
	}
});
