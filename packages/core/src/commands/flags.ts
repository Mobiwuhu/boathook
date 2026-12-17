import { t } from "@boathook/i18n";
/**
 * Format an error message for unknown flags.
 */
export function unknownFlagsError(command: string, flags: string[]): string {
	const plural = flags.length > 1 ? "flags" : "flag";
	return t("commands.flags.unknownRunHelpUsage", {
		plural,
		command,
		flags: flags.join(", "),
		command2: command,
	});
}
