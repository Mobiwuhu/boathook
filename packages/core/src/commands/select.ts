import { t } from "@boathook/i18n";
import { CommandError, pluginError } from "@boathook/plugin-sdk";
import type { ElementHandle, Locator } from "playwright";
import { driverOptions } from "../browser/driver.ts";
import { jsonResponse, type Response } from "../ipc/result.ts";

import type { ElementInvocation } from "./locator-actions.ts";

type By = "value" | "label";
type Choice = {
	value: string | null;
	label: string | null;
	disabled: boolean;
	selected: boolean;
};
const normalize = (label: string) => label.trim().replace(/\s+/gu, " ");

// Resolve the whole request before changing any option. Duplicate labels may
// represent one value, but two options without a value remain distinct.
export function chooseOptions(
	items: Choice[],
	inputs: string[],
	multiple: boolean,
	by?: By,
) {
	if (!inputs.length) throw new Error(t("commands.select.provideAnOption"));
	if (!multiple && inputs.length > 1)
		throw new CommandError(
			"not_multiple",
			t("commands.select.notMultipleControlAcceptsOneOption"),
		);
	const chosen = new Set<number>();
	for (const input of inputs) {
		const matches = items.flatMap(({ value, label }, index) =>
			(by !== "label" && input === value) ||
			(by !== "value" &&
				label !== null &&
				normalize(input) === normalize(label))
				? [index]
				: [],
		);
		if (!matches.length)
			throw new CommandError(
				"option_not_found",
				t("commands.select.optionNotFoundNoMatchAmong", {
					length: items.length,
				}),
			);
		const values = new Set(matches.map((i) => items[i]?.value ?? i));
		if (values.size > 1)
			throw new CommandError(
				"ambiguous",
				t("commands.select.ambiguousOptionsMatchSpecifyUniqueValue", {
					length: matches.length,
				}),
			);
		const index = matches.find((i) => !items[i]?.disabled);
		if (index === undefined)
			throw new CommandError(
				"disabled",
				t("commands.select.disabledMatchingOptionDisabled"),
			);
		chosen.add(index);
	}
	return Array.from(chosen);
}

type ElementRef = ElementHandle<Node>;
async function customList(
	locator: Locator,
	field: ElementRef,
	collapsed: boolean,
) {
	if (collapsed) await field.click(driverOptions());
	const controls = await field.evaluate((el) =>
		el instanceof Element
			? (el.getAttribute("aria-controls") ?? el.getAttribute("aria-owns"))
			: null,
	);
	let root = locator;
	if (controls) {
		const frame = await field.ownerFrame();
		if (!frame || !/^\S+$/.test(controls))
			throw new Error(t("commands.select.expectedOneAssociatedOptionList"));
		root = frame.locator(`[id=${JSON.stringify(controls)}]`);
	} else if (
		(await locator.getAttribute("role", driverOptions())) === "combobox" &&
		!(await locator.getByRole("option").count())
	) {
		throw new Error(t("commands.select.comboboxHasNoAssociatedOptionList"));
	}
	await root.waitFor({ state: "visible", ...driverOptions() });
	const options = root.getByRole("option");
	await options.first().waitFor({ state: "visible", ...driverOptions() });
	return root;
}

export async function handleSelect(
	{ locator, target, json }: ElementInvocation,
	inputs: string[],
	by?: By,
): Promise<Response> {
	const field = await locator.elementHandle(driverOptions());
	if (!field) return { ok: false, error: t("commands.select.controlNotFound") };
	let options: ElementRef[] = [];
	try {
		const kind = await field.evaluate((el) =>
			el instanceof HTMLSelectElement ? "select" : el.getAttribute("role"),
		);
		if (kind !== "select" && kind !== "listbox" && kind !== "combobox")
			throw new Error(t("commands.select.expectedSelectListboxOrCombobox"));
		if (await field.isDisabled())
			throw new CommandError(
				"disabled",
				t("commands.select.disabledControlDisabled"),
			);
		const native = kind === "select";
		const root = native
			? undefined
			: await customList(
					locator,
					field,
					kind === "combobox" &&
						(await field.getAttribute("aria-expanded")) === "false",
				);
		options = root
			? await root.getByRole("option").elementHandles()
			: await field.$$("option");
		const { items, multiple } = await field.evaluate(
			(el, { options, selectionChanged }) => {
				const first = options[0];
				const list =
					first instanceof Element
						? (first.closest('[role="listbox"]') ?? el)
						: el;
				return {
					multiple:
						el instanceof HTMLSelectElement
							? el.multiple
							: list.getAttribute("aria-multiselectable") === "true",
					items: options.map((node) => {
						if (
							!(node instanceof Element) ||
							!node.isConnected ||
							!el.isConnected
						)
							throw new Error(selectionChanged);
						if (node instanceof HTMLOptionElement)
							return {
								value: node.value,
								label: node.label,
								disabled: node.matches(":disabled"),
								selected: node.selected,
							};
						return {
							value:
								node.getAttribute("value") ?? node.getAttribute("data-value"),
							label: null,
							disabled: !!node.closest("[aria-disabled=true],:disabled"),
							selected: node.getAttribute("aria-selected") === "true",
						};
					}),
				};
			},
			{ options, selectionChanged: t("commands.select.selectionChanged") },
		);
		// Let the driver compute accessible names, including hidden labels and
		// nested markup. Match against the pinned nodes, never their position.
		if (root && by !== "value") {
			for (const name of new Set(inputs)) {
				const matched = await root
					.getByRole("option", { name, exact: true })
					.evaluateAll((nodes, all) => {
						const set = new Set<Node>(nodes);
						return all.map((node) => set.has(node));
					}, options);
				for (const [index, item] of items.entries())
					if (matched[index]) item.label = name;
			}
		}
		const indices = chooseOptions(items, inputs, multiple, by);
		const chosen = indices.map((index) => options[index] as ElementRef);
		if (native) await field.selectOption(chosen, driverOptions());
		else
			for (const index of indices) {
				if (multiple && items[index]?.selected) continue;
				await (options[index] as ElementRef).click(driverOptions());
			}
		if (json)
			return jsonResponse({
				target,
				count: indices.length,
				indices,
			});
		return {
			ok: true,
			data: t("commands.select.selectedOptionS", { length: indices.length }),
		};
	} catch (err) {
		return pluginError(err);
	} finally {
		await Promise.all(
			[field, ...options].map((node) => node.dispose().catch(() => {})),
		);
	}
}
