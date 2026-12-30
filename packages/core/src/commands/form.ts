import { t } from "@boathook/i18n";
import type { Locator } from "playwright";
import { driverOptions } from "../browser/driver.ts";
import type { DocumentRoot } from "../browser/tabs.ts";
import { jsonResponse, type Response } from "../ipc/result.ts";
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
): Promise<PreparedField> {
	const locator = namedElementTarget(
		root,
		typeof value === "boolean" ? ["check"] : ["fill", "select"],
		name,
	);
	if (!(await locator.count()))
		throw new Error(t("commands.form.noMatchingFormFieldFound"));

	// The strict reads validate the targets before the batch starts writing.
	if (typeof value === "boolean") {
		await locator.isChecked(driverOptions());
		const action = value ? elementActions.check : elementActions.uncheck;
		return {
			key,
			locator,
			checked: value,
			run: action.run,
		};
	}
	const menu = await locator.evaluate(
		(el) =>
			el instanceof HTMLSelectElement ||
			el.matches('[role="listbox"], [role="combobox"]:not(input)'),
		undefined,
		driverOptions(),
	);
	return {
		key,
		locator,
		run: (element) =>
			menu
				? handleSelect(element, [value])
				: elementActions.fill.run(element, value),
	};
}

type CompletedField = {
	key: string;
	result: object;
	text: () => string | boolean;
};
type FieldFailure = { key: string; message: string };

function report(
	completed: CompletedField[],
	errors: FieldFailure[],
	json: boolean,
): Response {
	const filled = completed.map(({ key, result, text }) => ({
		key,
		result: json ? result : text(),
	}));
	if (json && !errors.length) return jsonResponse({ filled });
	const lines: string[] = [];
	if (filled.length && !json) {
		lines.push(
			filled.length === 1
				? t("commands.form.filledOneField")
				: t("commands.form.filledFields", { length: filled.length }),
			...filled.map(({ key, result }) => `  ✓ ${key}: ${result}`),
		);
	}
	if (!errors.length) return { ok: true, data: lines.join("\n") };
	lines.push(
		errors.length === 1
			? t("commands.form.failedOneField")
			: t("commands.form.failedFields", { length: errors.length }),
		...errors.map(({ key, message }) => `  ✗ ${key}: ${message}`),
	);
	return {
		ok: false,
		error: lines.join("\n"),
		...(json && { report: jsonResponse({ filled, errors }) }),
	};
}

export async function handleForm(
	context: Pick<PageInvocation, "target" | "page" | "request" | "signal">,
	fields: Field[],
): Promise<Response> {
	const root = context.target();
	const prepared: PreparedField[] = [];
	const errors: FieldFailure[] = [];
	for (const field of fields) {
		context.signal?.throwIfAborted();
		try {
			prepared.push(await prepareField(root, field));
		} catch (error) {
			errors.push({
				key: field.key,
				message: error instanceof Error ? error.message : String(error),
			});
		}
	}
	if (errors.length) return report([], errors, !!context.request.json);
	const filled: CompletedField[] = [];
	// An answer can transfer the whole form after earlier fields were filled.
	// Keep the sanitized field outcomes until the last recipient is known.
	for (const field of prepared) {
		context.signal?.throwIfAborted();
		const result = await runElementAction(
			context,
			field.key,
			() => field.locator,
			field.run,
			(data, text) => {
				const { key, checked } = field;
				filled.push({ key, result: data, text: () => checked ?? text() });
				return jsonResponse(data);
			},
		);
		if (!result.ok)
			return report(
				filled,
				[{ key: field.key, message: result.error }],
				!!context.request.json,
			);
	}
	return report(filled, [], !!context.request.json);
}
