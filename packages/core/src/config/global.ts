import { isDeepStrictEqual } from "node:util";
import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import {
	applyEdits,
	createScanner,
	type Edit,
	type Node,
	type ParseError,
	parseTree,
} from "jsonc-parser";
import { fields } from "./fields.ts";
import { applyLocalConfig, readGlobalDocument } from "./local.ts";
import { fieldAt, mapSettings, settingAt } from "./settings.ts";

function requireField(key: string) {
	const field = fieldAt(fields, key);
	if (!field)
		throw new CommandError(
			"INVALID_ARGUMENTS",
			t("config.global.unknownKey"),
			2,
		);
	return field;
}

export async function showGlobalConfig() {
	const { raw, revision } = await readGlobalDocument();
	const settings = mapSettings(fields, (field, path) => {
		const value = settingAt(raw, path);
		if (value !== undefined)
			return field.sensitive ? { configured: true } : value;
	});
	return { revision, settings };
}

export async function getGlobalSetting(key: string) {
	const field = requireField(key);
	const { raw, revision } = await readGlobalDocument();
	const value = settingAt(raw, key);
	const configured = value !== undefined;
	return {
		revision,
		key,
		configured,
		...(configured && !field.sensitive && { value }),
	};
}

function parseValue(input: string): unknown {
	try {
		return JSON.parse(input);
	} catch {
		// Durations, enum values and URLs can be supplied without JSON quotes.
		return input;
	}
}

export async function updateGlobalSetting(key: string, input?: string) {
	const field = requireField(key);
	const value = input === undefined ? undefined : parseValue(input);
	if (value !== undefined && !field.schema.safeParse(value).success)
		throw new CommandError(
			"INVALID_CONFIG",
			t("config.global.invalidField", { field: key }),
		);
	const { raw, source, revision } = await readGlobalDocument();
	if (isDeepStrictEqual(settingAt(raw, key), value))
		return { key, revision, changed: false };
	const next = editSetting(source, key.split("."), value);
	return { key, revision: applyLocalConfig(next, revision), changed: true };
}

// Use offsets in the original document, including any BOM. Never regenerate
// an existing group from parsed values, which would discard comments.
function editSetting(source: string, path: string[], value: unknown) {
	const errors: ParseError[] = [];
	let group = parseTree(source.replace(/^\uFEFF/, " "), errors, {
		allowTrailingComma: true,
	});
	if (errors.length)
		throw new CommandError(
			"INVALID_CONFIG",
			t("config.session.invalidJsonOrJsonc"),
		);
	for (const [index, key] of path.entries()) {
		if (!group || group.type !== "object") break;
		const matches: Node[] =
			group.children?.filter((item) => item.children?.[0]?.value === key) ?? [];
		if (matches.length > 1)
			throw new CommandError("INVALID_CONFIG", t("config.global.duplicateKey"));
		const property = matches[0];
		if (!property) {
			if (value === undefined) break;
			const nested = path
				.slice(index + 1)
				.reduceRight<unknown>((item, name) => ({ [name]: item }), value);
			// Prepend before any comments on existing keys, matching the first indent.
			const offset = group.offset + 1;
			const indent = source.slice(offset).match(/^\s*/)?.[0] ?? "";
			return applyEdits(source, [
				{
					offset,
					length: 0,
					content: `${indent}${JSON.stringify(key)}: ${JSON.stringify(nested)}${group.children?.length ? "," : ""}`,
				},
			]);
		}
		group = property.children?.[1];
		if (index !== path.length - 1) continue;
		if (value === undefined) return removeProperty(source, property);
		if (group)
			return applyEdits(source, [
				{
					offset: group.offset,
					length: group.length,
					content: JSON.stringify(value),
				},
			]);
	}
	throw new CommandError(
		"INVALID_CONFIG",
		t("config.session.invalidJsonOrJsonc"),
	);
}

function removeProperty(source: string, property: Node) {
	// Removing a range up to the next key would consume neighboring comments.
	// Remove one comma separately, including a trailing comma on an only key.
	const { offset, length } = property;
	const edits: Edit[] = [{ offset, length, content: "" }];
	const scanner = createScanner(source, true);
	scanner.setPosition(offset + length);
	scanner.scan();
	if (source[scanner.getTokenOffset()] !== ",") {
		const previous = property.parent?.children?.findLast(
			(item) => item.offset < offset,
		);
		if (!previous) return applyEdits(source, edits);
		scanner.setPosition(previous.offset + previous.length);
		scanner.scan();
		if (source[scanner.getTokenOffset()] !== ",")
			throw new CommandError(
				"INVALID_CONFIG",
				t("config.session.invalidJsonOrJsonc"),
			);
	}
	edits.push({ offset: scanner.getTokenOffset(), length: 1, content: "" });
	return applyEdits(source, edits);
}
