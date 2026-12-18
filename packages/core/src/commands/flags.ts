import { t } from "@boathook/i18n";
/**
 * Format an error message for unknown flags.
 */
export function unknownFlagsError(command: string, flags: string[]): string {
	const values = { command, flags: flags.join(", ") };
	return flags.length > 1
		? t("commands.flags.unknownFlags", values)
		: t("commands.flags.unknownFlag", values);
}
