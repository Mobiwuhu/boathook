import type { DocumentRoot } from "../browser/tabs.ts";

import type { Response } from "../ipc/protocol.ts";
import { handleFill } from "./fill.ts";
import { namedLocator } from "./locator-actions.ts";
import { handleSelect } from "./select.ts";
import { handleSnapshot } from "./snapshot.ts";

/** Strip trailing colons/punctuation and trim whitespace so users can write
 *  keys like "Username:" or " Email " and still match the accessible name. */
function normaliseKey(key: string): string {
	return key.trim().replace(/:+$/, "").trim();
}

export async function handleForm(
	page: DocumentRoot,
	args: string[],
): Promise<Response> {
	// Parse --data flag
	let dataStr: string | undefined;
	let autoSnapshot = false;

	const unknownFlags: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === undefined) continue;
		if (arg === "--data") {
			dataStr = args[i + 1];
			i++;
		} else if (arg === "--auto-snapshot") {
			autoSnapshot = true;
		} else if (arg.startsWith("--")) {
			unknownFlags.push(arg);
		} else {
			return { ok: false, error: "Unexpected form argument." };
		}
	}

	if (unknownFlags.length > 0) {
		return {
			ok: false,
			error: `Unknown flag${unknownFlags.length > 1 ? "s" : ""}: ${unknownFlags.join(", ")}. Run 'boathook help form' for usage.`,
		};
	}

	if (!dataStr) {
		return {
			ok: false,
			error:
				'Usage: boathook --session NAME form --data \'{"field":"value",...}\' [--auto-snapshot]\n\nFills multiple form fields in one command. Keys are matched against field labels/names.',
		};
	}

	let data: Record<string, string | boolean>;
	try {
		data = JSON.parse(dataStr);
	} catch {
		return {
			ok: false,
			error: 'Invalid JSON for --data. Expected: {"field": "value", ...}',
		};
	}

	if (typeof data !== "object" || data === null || Array.isArray(data)) {
		return {
			ok: false,
			error:
				"Invalid --data: must be a JSON object mapping field names to values.",
		};
	}

	const filled: string[] = [];
	const errors: string[] = [];
	for (const [fieldName, value] of Object.entries(data)) {
		const name = normaliseKey(fieldName);
		if (!name || (typeof value !== "boolean" && typeof value !== "string")) {
			errors.push(
				`${fieldName}: expected a field name and a string or boolean`,
			);
			continue;
		}
		try {
			const field =
				typeof value === "boolean"
					? namedLocator(page, ["checkbox", "radio", "switch"], name)
					: namedLocator(
							page,
							["textbox", "searchbox", "spinbutton", "combobox", "listbox"],
							name,
						)
							.or(page.getByLabel(name))
							.or(page.getByPlaceholder(name));
			if (!(await field.count()))
				throw new Error("no matching form field found");
			if (typeof value === "boolean") {
				await field.setChecked(value, { timeout: 5000 });
				filled.push(`${fieldName}: ${value}`);
				continue;
			}
			const menu = await field.evaluate(
				(el) =>
					el instanceof HTMLSelectElement ||
					el.matches('[role="listbox"], [role="combobox"]:not(input)'),
			);
			const result = menu
				? await handleSelect(field, [value])
				: await handleFill(field, value);
			if (!result.ok) throw new Error(result.error);
			filled.push(`${fieldName}: ${result.data}`);
		} catch (err) {
			errors.push(
				`${fieldName}: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
	}

	const lines: string[] = [];
	if (filled.length > 0) {
		lines.push(
			`Filled ${filled.length} field${filled.length !== 1 ? "s" : ""}:`,
		);
		for (const f of filled) {
			lines.push(`  ✓ ${f}`);
		}
	}
	if (errors.length > 0) {
		lines.push(
			`Failed ${errors.length} field${errors.length !== 1 ? "s" : ""}:`,
		);
		for (const e of errors) {
			lines.push(`  ✗ ${e}`);
		}
	}

	let result = lines.join("\n");

	if (autoSnapshot) {
		const snapshotResult = await handleSnapshot(page);
		if (snapshotResult.ok) {
			result += `\n\n${snapshotResult.data}`;
		}
	}

	if (errors.length > 0) {
		return { ok: false, error: result };
	}

	return { ok: true, data: result };
}
