import { expect, mock, test } from "bun:test";
import { withLanguage } from "@boathook/i18n";
import { workflowsCommands } from "../packages/core/src/commands/definitions/workflows.ts";
import { prepareCli } from "./support/commands.ts";

type Field = {
	name: string;
	role?: string;
	label?: boolean;
	placeholder?: boolean;
	checked?: boolean;
};

function formContext(...fields: Field[]) {
	const request = { json: false };
	const fill = mock(async (_value: string) => {});
	const setChecked = mock(async (value: boolean) => value);
	function match(nodes: Field[]) {
		const unique = () => {
			if (nodes.length !== 1) throw new Error("strict mode violation");
			return nodes[0] as Field;
		};
		return {
			nodes,
			or(other: { nodes: Field[] }) {
				return match([...new Set([...nodes, ...other.nodes])]);
			},
			count: async () => nodes.length,
			isChecked: async () => unique().checked ?? false,
			evaluate: async () => {
				unique();
				return false;
			},
			elementHandle: async () => {
				const field = unique();
				return {
					fill,
					isChecked: async () => field.checked ?? false,
					isDisabled: async () => false,
					setChecked,
					dispose: async () => {},
					evaluate: async () => ({ actualLength: 0 }),
				};
			},
		};
	}
	const root = {
		getByRole: (role: string, { name }: { name: string }) =>
			match(
				fields.filter((field) => field.name === name && field.role === role),
			),
		getByLabel: (name: string) =>
			match(fields.filter((field) => field.name === name && field.label)),
		getByPlaceholder: (name: string) =>
			match(fields.filter((field) => field.name === name && field.placeholder)),
	};
	return {
		context: { target: () => root, request } as never,
		request,
		fill,
		setChecked,
	};
}

const prepare = (args: string[]) =>
	prepareCli(workflowsCommands.form, "form", args);

test.each([
	[[]],
	[["--data"]],
	[["--data", "not-json"]],
	[["--data", "[1,2,3]"]],
	[["--data", "null"]],
	[["--data", '{"Email":"value","Label":4}']],
	[["--data", '{"Label":4,"Email":"value"}']],
	[["--data", '{"Email":"value"," : ":true}']],
	[["--data", '{"Email":"value"," Email:":"duplicate"}']],
	[["--data", '{"Email":"value"}', "--bogus"]],
	[["--data", "{}", "--data", "{}"]],
	[["--data", '{"Email":"value"}', "surplus"]],
])("rejects invalid form arguments during preparation %j", (args) => {
	expect(prepare(args)).toMatchObject({ ok: false, code: "INVALID_ARGUMENTS" });
});

test("JSON form receipts report field outcomes without exposing supplied values", async () => {
	const { context, request, fill } = formContext(
		{ name: "Code", role: "textbox" },
		{ name: "One", role: "checkbox" },
	);
	request.json = true;
	const action = prepare([
		"--data",
		JSON.stringify({ Code: "sensitive", One: true }),
	]);
	if (!action.ok) throw Error(action.error);
	const result = await action.run(context);
	expect(result).toMatchObject({
		ok: true,
		format: "json",
		data: {
			filled: [
				{ key: "Code", result: { requestedLength: 9 } },
				{ key: "One", result: { checked: true } },
			],
		},
	});
	expect(JSON.stringify(result)).not.toContain("sensitive");
	const invalid = prepare([
		"--data",
		JSON.stringify({ Code: "sensitive", Missing: "ignored" }),
	]);
	if (!invalid.ok) throw Error(invalid.error);
	const failure = await invalid.run(context);
	expect(failure).toMatchObject({
		ok: false,
		report: {
			format: "json",
			data: { filled: [], errors: [{ key: "Missing" }] },
		},
	});
	expect(fill).toHaveBeenCalledTimes(1);
});

test.each([
	true,
	false,
])("a dialog transfers the entire form to the final recipient (json=%s)", async (json) => {
	const { context, request, fill, setChecked } = formContext(
		{ name: "Code", role: "textbox" },
		{ name: "One", role: "checkbox" },
		{ name: "Next", role: "textbox" },
	);
	request.json = !json;
	setChecked.mockImplementation(async (value) => {
		request.json = json;
		return value;
	});
	const action = prepare([
		"--data",
		JSON.stringify({ Code: "private", One: true, Next: "secret" }),
	]);
	if (!action.ok) throw Error(action.error);
	const response = await action.run(context);
	expect(fill).toHaveBeenCalledTimes(2);
	expect(setChecked).toHaveBeenCalledTimes(1);
	expect(JSON.stringify(response)).not.toMatch(/private|secret/);
	if (json)
		expect(response).toMatchObject({
			ok: true,
			format: "json",
			data: {
				filled: [
					{ key: "Code", result: { requestedLength: 7 } },
					{ key: "One", result: { checked: true, changed: true } },
					{ key: "Next", result: { requestedLength: 6 } },
				],
			},
		});
	else
		expect(response).toEqual({
			ok: true,
			data: "Filled 3 fields:\n  ✓ Code: Filled\n  ✓ One: true\n  ✓ Next: Filled",
		});
});

test("form resolves accessible names, labels and placeholders using the element actions", async () => {
	const { context, fill, setChecked } = formContext(
		{ name: "Code", role: "textbox" },
		{ name: "Email", label: true },
		{ name: "Search", placeholder: true },
		{ name: "One", role: "menuitemcheckbox" },
		{ name: "Remember me", role: "checkbox", checked: true },
	);
	const action = prepare([
		"--data",
		'{" Code: ":"sensitive","Email":"email","Search":"","One":true,"Remember me":false}',
	]);
	if (!action.ok) throw new Error(action.error);
	const result = await action.run(context);
	expect(result).toMatchObject({
		ok: true,
		data: expect.stringContaining("Filled 5 fields"),
	});
	expect(JSON.stringify(result)).not.toContain("sensitive");
	expect(fill.mock.calls.map(([value]) => value)).toEqual([
		"sensitive",
		"email",
		"",
	]);
	expect(setChecked.mock.calls.map(([value]) => value)).toEqual([true, false]);
	await withLanguage("zh-CN", async () => {
		expect(await action.run(context)).toMatchObject({
			ok: true,
			data: expect.stringMatching(/^已填写 5 个字段：\n/),
		});
		expect(await action.run(formContext().context)).toMatchObject({
			ok: false,
			error: expect.stringMatching(/^5 个字段填写失败：\n/),
		});
	});
});

test.each([
	{
		fields: [{ name: "Code", role: "textbox" }],
		error: "no matching form field found",
	},
	{
		fields: [
			{ name: "Code", role: "textbox" },
			{ name: "Email", role: "textbox" },
			{ name: "Email", label: true },
		],
		error: "strict mode violation",
	},
])("form validates every target before filling (%j)", async ({
	fields,
	error,
}) => {
	const { context, fill } = formContext(...fields);
	const action = prepare(["--data", '{"Code":"value","Email:":"second"}']);
	if (!action.ok) throw new Error(action.error);
	const result = await action.run(context);
	if (result.ok) throw new Error("Expected field error");
	expect(result.error).toContain("Email:");
	expect(result.error).toContain(error);
	expect(fill).not.toHaveBeenCalled();
});
