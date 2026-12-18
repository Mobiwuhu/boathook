import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import { z } from "incur";
import type { PageEnvironment, Throttle } from "../browser/environment.ts";
import { jsonResponse, type Response } from "../ipc/result.ts";

// CLI throughput is KiB/s. CDP and the machine-readable receipt use bytes/s.
const presets = {
	"slow-3g": { download: 50, upload: 25, latency: 2000 },
	"3g": { download: 187, upload: 75, latency: 400 },
	"4g": { download: 1500, upload: 750, latency: 60 },
	wifi: { download: 3750, upload: 1500, latency: 20 },
	cable: { download: 6250, upload: 3125, latency: 5 },
};
export const throttleArgs = z.object({
	preset: z
		.enum(["slow-3g", "3g", "4g", "wifi", "cable", "status", "off"])
		.optional(),
});
const number = z
	.string()
	.regex(/^\d+$/)
	.refine((value) => Number.isSafeInteger(Number(value) * 1024));
const rate = number.refine((value) => Number(value) > 0);
export const throttleOptions = z.object({
	download: rate.optional(),
	upload: rate.optional(),
	latency: number.optional(),
});

type Mode = z.infer<typeof throttleArgs>["preset"];
type Options = z.infer<typeof throttleOptions>;

function limitFor(
	preset: Exclude<Mode, "off" | "status">,
	options: Options,
): Throttle {
	const {
		download = 500,
		upload = 100,
		latency = 0,
	} = preset ? presets[preset] : options;
	return {
		preset,
		download: Number(download) * 1024,
		upload: Number(upload) * 1024,
		latency: Number(latency),
	};
}

export function resolveThrottle(preset: Mode, options: Options) {
	const custom = Object.values(options).some((v) => v !== undefined);
	if (Boolean(preset) === custom)
		throw new CommandError(
			"INVALID_ARGUMENTS",
			t("commands.throttle.specifyOneThrottlePresetStatusOff"),
			2,
		);
	return preset === "off" || preset === "status"
		? preset
		: limitFor(preset, options);
}

export async function handleThrottle(
	environment: PageEnvironment,
	mode: ReturnType<typeof resolveThrottle>,
	json = false,
): Promise<Response> {
	if (mode !== "status")
		await environment.throttle(mode === "off" ? undefined : mode);
	const { limit, offline } = environment.networkStatus();
	if (json) return jsonResponse({ offline, throttle: limit ?? null });
	const status = limit
		? t("commands.throttle.kbSKbSMsLatency", {
				preset: limit.preset ?? "custom",
				download: limit.download / 1024,
				upload: limit.upload / 1024,
				latency: limit.latency,
			})
		: mode === "off"
			? "disabled"
			: "off";
	return {
		ok: true,
		data: t("commands.throttle.status", {
			status,
			offline: offline ? t("commands.throttle.sessionOffline") : "",
		}),
	};
}
