import { t } from "@boathook/i18n";
import { z } from "incur";
import ms from "ms";

export const unlimited = "unlimited";

// Restrict CLI units before calling ms, which also accepts bare milliseconds.
export const durationMs = z
	.string()
	.regex(/^\d+[dhm]$/, {
		error: () => t("runtime.duration.useDurationSuchAsMH"),
	})
	.transform(milliseconds)
	.pipe(z.number().int());

export const positiveDurationMs = durationMs.refine((value) => value > 0, {
	error: () => t("runtime.duration.usePositiveDurationSuchAsM"),
});

// Keep the original unit in the saved settings and in config inspect.
export function milliseconds(value: string) {
	return ms(value as ms.StringValue);
}

export function idleDurationMs(value?: string) {
	return value && value !== unlimited ? milliseconds(value) : undefined;
}

export const stopDuration = z.string().refine(
	(value) => {
		if (value === unlimited) return true;
		if (!/^\d+[smhd]$/.test(value)) return false;
		const duration = milliseconds(value);
		return Number.isSafeInteger(duration) && duration > 0;
	},
	{ error: () => t("runtime.duration.usePositiveStopDuration") },
);
