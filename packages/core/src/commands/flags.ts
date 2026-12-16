/**
 * Format an error message for unknown flags.
 */
export function unknownFlagsError(command: string, flags: string[]): string {
	const plural = flags.length > 1 ? "flags" : "flag";
	return `Unknown ${plural} for '${command}': ${flags.join(", ")}. Run 'boathook help ${command}' for usage.`;
}
