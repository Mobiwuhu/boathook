import { CommandError } from "@boathook/plugin-sdk";
import { z } from "incur";

const maxNameLength = 64;
const nameRequirement = `名称须为 1 至 ${maxNameLength} 个 ASCII 字符，以字母或数字开头，可包含点、短横线和下划线。`;
export const profileNameSchema = z
	.string()
	.min(1, nameRequirement)
	.max(maxNameLength, nameRequirement)
	.regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/, nameRequirement);

export function parseProfileName(name: string): string {
	if (!profileNameSchema.safeParse(name).success)
		throw new CommandError("INVALID_ARGUMENTS", nameRequirement);
	return name;
}

const tabIdPrefix = "t-";
const tabNameRequirement = "标签页名称不能全为数字，也不能以 t- 开头。";
export const tabNameSchema = profileNameSchema.refine(
	(name) => !isTabId(name) && !/^\d+$/.test(name),
	tabNameRequirement,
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
			result.error.issues[0]?.message ?? tabNameRequirement,
			2,
		);
	return result.data;
}
