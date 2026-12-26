import { expect, test } from "bun:test";
import { withLanguage } from "@boathook/i18n";
import { selectBuiltinCommand } from "../packages/core/src/commands/catalog.ts";
import { prepareCli } from "./support/commands.ts";

// Exercise the command definitions so a dropped request.json flag fails here.
async function read(
	raw: string,
	json: boolean,
	command: string,
	...args: string[]
) {
	const match = selectBuiltinCommand(command, args);
	if (!match || match.failure || match.definition.scope !== "page")
		throw new Error("Expected a page command");
	const action = prepareCli(
		match.definition,
		[command, ...match.prefix].join(" "),
		match.args,
	);
	if (!action.ok) throw new Error(action.error);
	if (!("run" in action)) throw new Error("Expected a page reader");
	const locator = {
		count: async () => 1,
		innerText: async () => raw,
		evaluate: async () => raw,
	};
	const root = {
		innerText: async () => raw,
		evaluate: async () => raw,
		locator: () => locator,
		getByTestId: () => locator,
	};
	const page = { title: async () => raw, url: () => raw };
	return action.run({ page, target: () => root, request: { json } } as never);
}

test("title and url return literal strings in the corresponding JSON fields", async () => {
	for (const [command, value] of [
		["title", ""],
		["title", "42"],
		["title", '  标题🙂\n{"ok":false}  '],
		["url", "https://example.com/?q=%20%2B&x=1#title"],
	] as const) {
		expect(await read(value, true, command)).toEqual({
			ok: true,
			format: "json",
			data: { [command]: value },
		});
		expect(await read(value, false, command)).toEqual({
			ok: true,
			data: value,
		});
	}
});

const exact = `${"长".repeat(49_998)}🙂`;
const beforeEmoji = "长".repeat(49_999);
for (const [command, ...args] of [
	["text"],
	["text", "main"],
	["find", "testid", "result", "text"],
	["html"],
	["html", "--inner"],
	["html", "main"],
	["html", "main", "--inner"],
] as const) {
	test(`${[command, ...args].join(" ")} preserves raw content and whole Unicode characters`, async () => {
		const key = command === "html" ? "html" : "text";
		const raw = " \n<b>中文🙂</b>\n ";
		for (const [value, expected, truncated] of [
			[raw, raw, false],
			[exact, exact, false],
			[`${exact}x`, exact, true],
			[`${beforeEmoji}🙂`, beforeEmoji, true],
		] as const) {
			for (const language of ["en", "zh-CN"]) {
				const result = await withLanguage(language, () =>
					read(value, true, command, ...args),
				);
				expect(result).toEqual({
					ok: true,
					format: "json",
					data: { [key]: expected, truncated },
				});
			}
		}
		expect(await read(raw, false, command, ...args)).toEqual({
			ok: true,
			data: raw,
		});
	});
}
