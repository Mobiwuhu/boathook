import { t } from "@boathook/i18n";
import type { Locator } from "playwright";
import type { DocumentRoot } from "../browser/tabs.ts";
import type { Response } from "../ipc/result.ts";
import { browserTimeout } from "../runtime/timeout.ts";
import type { PageInvocation } from "./definitions/definition.ts";
import {
	type ElementInvocation,
	elementActions,
	namedElementTarget,
	runElementAction,
} from "./locator-actions.ts";
import { handleSelect } from "./select.ts";

type Field = { key: string; name: string; value: string | boolean };

export function parseFormData(text: string): Field[] {
	let data: unknown;
	try {
		data = JSON.parse(text);
	} catch {
		throw new Error(t("commands.form.invalidJsonDataExpectedAnObject"));
	}
	if (typeof data !== "object" || data === null || Array.isArray(data))
		throw new Error(t("commands.form.invalidDataMustBeJsonObject"));
	const names = new Set<string>();
	return Object.entries(data).map(([key, value]) => {
		const name = key.trim().replace(/:+$/, "").trim();
		if (!name || (typeof value !== "string" && typeof value !== "boolean"))
			throw new Error(t("commands.form.expectedFieldNameAndStringOr", { key }));
		if (names.has(name))
			throw new Error(t("commands.form.duplicateFormFieldName", { key }));
		names.add(name);
		return { key, name, value };
	});
}

type PreparedField = {
	key: string;
	locator: Locator;
	checked?: boolean;
	run: (element: ElementInvocation) => Promise<Response>;
};

async function prepareField(
	root: DocumentRoot,
	{ key, name, value }: Field,
	deadline?: number,
): Promise<PreparedField> {
	const locator = namedElementTarget(
		root,
		typeof value === "boolean" ? ["check"] : ["fill", "select"],
		name,
	);
	if (!(await locator.count()))
		throw new Error(t("commands.form.noMatchingFormFieldFound"));
	const timeout = browserTimeout(deadline);
	// The strict reads validate the targets before the batch starts writing.
	if (typeof value === "boolean") {
		await locator.isChecked({ timeout });
		const action = value ? elementActions.check : elementActions.uncheck;
		return {
			key,
			locator,
			checked: value,
			run: (element) => action.run({ ...element, json: false }),
		};
	}
	const menu = await locator.evaluate(
		(el) =>
			el instanceof HTMLSelectElement ||
			el.matches('[role="listbox"], [role="combobox"]:not(input)'),
		undefined,
		{ timeout },
	);
	return {
		key,
		locator,
		run: (element) =>
			menu
				? handleSelect(element.locator, [value])
				: elementActions.fill.run({ ...element, json: false }, value),
	};
}

function report(filled: string[], errors: string[]): Response {
	const lines: string[] = [];
	if (filled.length > 0) {
		lines.push(
			t("commands.form.filledField", {
				length: filled.length,
				suffix: filled.length === 1 ? "" : "s",
			}),
			...filled,
		);
	}
	if (errors.length > 0) {
		lines.push(
			t("commands.form.failedField", {
				length: errors.length,
				suffix: errors.length === 1 ? "" : "s",
			}),
			...errors,
		);
		return { ok: false, error: lines.join("\n") };
	}
	return { ok: true, data: lines.join("\n") };
}

export async function handleForm(
	context: PageInvocation,
	fields: Field[],
): Promise<Response> {
	const root = context.target();
	const prepared: PreparedField[] = [];
	const errors: string[] = [];
	for (const field of fields) {
		context.signal?.throwIfAborted();
		try {
			prepared.push(await prepareField(root, field, context.executionDeadline));
		} catch (error) {
			errors.push(
				`  ✗ ${field.key}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	if (errors.length) return report([], errors);
	const filled: string[] = [];
	for (const field of prepared) {
		context.signal?.throwIfAborted();
		const result = await runElementAction(
			context,
			field.key,
			() => field.locator,
			field.run,
		);
		if (!result.ok)
			return report(filled, [`  ✗ ${field.key}: ${result.error}`]);
		filled.push(`  ✓ ${field.key}: ${field.checked ?? result.data}`);
	}
	return report(filled, []);
}
