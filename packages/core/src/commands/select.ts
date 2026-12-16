import { CommandError, pluginError } from "@boathook/plugin-sdk";
import type { ElementHandle, Locator } from "playwright";
import type { Response } from "../ipc/result.ts";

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
	if (!inputs.length) throw new Error("Provide an option.");
	if (!multiple && inputs.length > 1)
		throw new CommandError(
			"not_multiple",
			"not_multiple: the control accepts one option.",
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
				`option_not_found: no match among ${items.length} options.`,
			);
		const values = new Set(matches.map((i) => items[i]?.value ?? i));
		if (values.size > 1)
			throw new CommandError(
				"ambiguous",
				`ambiguous: ${matches.length} options match. Specify a unique value with --by value.`,
			);
		const index = matches.find((i) => !items[i]?.disabled);
		if (index === undefined)
			throw new CommandError(
				"disabled",
				"disabled: the matching option is disabled.",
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
	if (collapsed) await field.click({ timeout: 5000 });
	const controls = await field.evaluate((el) =>
		el instanceof Element
			? (el.getAttribute("aria-controls") ?? el.getAttribute("aria-owns"))
			: null,
	);
	let root = locator;
	if (controls) {
		const frame = await field.ownerFrame();
		if (!frame || !/^\S+$/.test(controls))
			throw new Error("Expected one associated option list.");
		root = frame.locator(`[id=${JSON.stringify(controls)}]`);
	} else if (
		(await locator.getAttribute("role")) === "combobox" &&
		!(await locator.getByRole("option").count())
	) {
		throw new Error("The combobox has no associated option list.");
	}
	await root.waitFor({ state: "visible", timeout: 5000 });
	const options = root.getByRole("option");
	await options.first().waitFor({ state: "visible", timeout: 5000 });
	return root;
}

export async function handleSelect(
	locator: Locator,
	inputs: string[],
	by?: By,
): Promise<Response> {
	const field = await locator.elementHandle({ timeout: 5000 });
	if (!field) return { ok: false, error: "Control not found." };
	let options: ElementRef[] = [];
	try {
		const kind = await field.evaluate((el) =>
			el instanceof HTMLSelectElement ? "select" : el.getAttribute("role"),
		);
		if (kind !== "select" && kind !== "listbox" && kind !== "combobox")
			throw new Error("Expected a select, listbox or combobox.");
		if (await field.isDisabled())
			throw new CommandError("disabled", "disabled: the control is disabled.");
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
		const { items, multiple } = await field.evaluate((el, options) => {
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
						throw new Error("Control changed during selection.");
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
		}, options);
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
		if (native) await field.selectOption(chosen, { timeout: 5000 });
		else
			for (const index of indices) {
				if (multiple && items[index]?.selected) continue;
				await (options[index] as ElementRef).click({ timeout: 5000 });
			}
		return { ok: true, data: `Selected ${indices.length} option(s)` };
	} catch (err) {
		return pluginError(err);
	} finally {
		await Promise.all(
			[field, ...options].map((node) => node.dispose().catch(() => {})),
		);
	}
}
