import { z } from "incur";
import ms from "ms";

// Restrict CLI units before calling ms, which also accepts bare milliseconds.
export const durationMs = z
	.string()
	.regex(/^\d+[dhm]$/, "Use a duration such as 30m, 24h or 7d.")
	.transform((value) => ms(value as ms.StringValue))
	.pipe(z.number().int());

export const positiveDurationMs = durationMs.refine(
	(value) => value > 0,
	"Use a positive duration such as 30m, 24h or 7d.",
);
