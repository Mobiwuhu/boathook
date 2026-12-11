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

export function requireWholeSession(space?: string): void {
	if (space !== undefined)
		throw new CommandError(
			"INVALID_SPACE_TARGET",
			"该命令作用于整个会话。请用 --session NAME 选择会话。",
		);
}
