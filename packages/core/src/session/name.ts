import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import { z } from "incur";

const maxNameLength = 64;
const nameRequirement = () =>
	t("session.name.nameMustBeAsciiCharactersStart", {
		maxNameLength,
	});
export const profileNameSchema = z
	.string()
	.min(1, { error: nameRequirement })
	.max(maxNameLength, { error: nameRequirement })
	.regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/, { error: nameRequirement });

export function parseProfileName(name: string): string {
	if (!profileNameSchema.safeParse(name).success)
		throw new CommandError("INVALID_ARGUMENTS", nameRequirement());
	return name;
}

const tabIdPrefix = "t-";
const tabNameRequirement = () => t("session.name.tabNameCannotBeAllDigits");
export const tabNameSchema = profileNameSchema.refine(
	(name) => !isTabId(name) && !/^\d+$/.test(name),
	{ error: tabNameRequirement },
);

export function isTabId(selector: string): boolean {
	return selector.startsWith(tabIdPrefix);
}

export function newTabId(): string {
	return `${tabIdPrefix}${crypto.randomUUID()}`;
}

export function parseTabName(name: string): string {
	const result = tabNameSchema.safeParse(name);
	if (!result.success)
		throw new CommandError(
			"INVALID_ARGUMENTS",
			result.error.issues[0]?.message ?? tabNameRequirement(),
			2,
		);
	return result.data;
}
