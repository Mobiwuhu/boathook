import { t } from "@boathook/i18n";
import { longFlag, type Schema, schemaFields } from "./prepare.ts";

// Admission (which work can overlap) and target (what --tab selects) are independent.
export type Target = "page" | "required" | "session" | "inventory";
export type TargetRule =
	| Target
	| { field: string; present: Target; absent: Target; enabledByDefault?: true };

export function defaultTarget(
	scope: "page" | "session" | "query" | "inspect",
): Target {
	return scope === "query" || scope === "inspect" ? "inventory" : scope;
}

export function enabled(value: unknown) {
	return value !== undefined && value !== false;
}

// Selection and admission hints use the same serialized input as the CLI.
export function enabledByDefault(
	schema: { args?: Schema; options?: Schema },
	name: string,
) {
	const option = longFlag(name);
	const field =
		schemaFields(schema.args).find(([key]) => key === name)?.[1] ??
		schemaFields(schema.options).find(([key]) => key === option)?.[1];
	return enabled(field?.default);
}

export function targetFor(
	rule: TargetRule,
	input: Record<string, unknown>,
): Target {
	if (typeof rule === "string") return rule;
	const value = input[rule.field];
	return enabled(value ?? rule.enabledByDefault) ? rule.present : rule.absent;
}

export function targetError(
	path: string,
	target: Target,
	options: { tab?: string; snapshotId?: string },
) {
	if (options.tab && target === "session")
		return t("commands.target.wholeSession", { path });
	if (!options.tab && target === "required")
		return t("help.definition.requiresTabNameOrTabId", { name: path });
	if (options.snapshotId && (target === "session" || target === "inventory"))
		return t("daemon.commands.unsupportedOption", {
			flag: "--snapshot-id",
			path,
		});
}
