import { t } from "@boathook/i18n";
import { z } from "incur";
import ms from "ms";

// Restrict CLI units before calling ms, which also accepts bare milliseconds.
export const durationMs = z
	.string()
	.regex(/^\d+[dhm]$/, {
		error: () => t("runtime.duration.useDurationSuchAsMH"),
	})
	.transform((value) => ms(value as ms.StringValue))
	.pipe(z.number().int());

export const positiveDurationMs = durationMs.refine((value) => value > 0, {
	error: () => t("runtime.duration.usePositiveDurationSuchAsM"),
});
