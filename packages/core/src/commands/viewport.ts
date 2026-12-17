import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import { type Display, desktop, desktopSize } from "../browser/display.ts";
import type { PageEnvironment } from "../browser/environment.ts";
import { jsonResponse, type Response } from "../ipc/result.ts";
import { deviceProfile } from "./devices.ts";

const presets = {
	mobile: { width: 375, height: 667 },
	tablet: { width: 768, height: 1024 },
	desktop: desktopSize,
};

type ViewportInput = {
	size?: string;
	height?: string;
	scale?: string;
	device?: string;
	preset?: string;
};
function invalid(message: string): never {
	throw new CommandError("INVALID_ARGUMENTS", message, 2);
}
export function resolveViewport({
	size,
	height,
	scale,
	device,
	preset,
}: ViewportInput): Display {
	if (
		[size, device, preset].filter((v) => v !== undefined).length !== 1 ||
		(height !== undefined && size === undefined) ||
		(scale !== undefined && height === undefined)
	)
		invalid(t("commands.viewport.specifySizeDeviceOrPresetThey"));
	if (device !== undefined)
		return (
			deviceProfile(device) ??
			invalid(t("commands.viewport.unknownDeviceRunDevicesList", { device }))
		);
	if (preset !== undefined) {
		if (!Object.hasOwn(presets, preset))
			invalid(
				t("commands.viewport.unknownPresetUseMobileTabletOr", { preset }),
			);
		return {
			...desktop(presets[preset as keyof typeof presets]),
			name: preset,
		};
	}
	const dimensions =
		height === undefined ? size?.split(/[xX]/) : [size, height];
	if (dimensions?.length !== 2)
		invalid(t("commands.viewport.expectedWxhOrSeparateWidthAnd"));
	const [width, h] = dimensions.map((value) => Number(value));
	if (
		!dimensions.every((value) => /^\d+$/.test(value ?? "")) ||
		!width ||
		!h ||
		width > 10_000_000 ||
		h > 10_000_000
	)
		invalid(t("commands.viewport.widthAndHeightMustBePositive"));
	const dpr = Number(scale ?? 1);
	if (
		!Number.isFinite(dpr) ||
		dpr <= 0 ||
		!/^(?:\d+\.?\d*|\.\d+)$/.test(scale ?? "1")
	)
		invalid(t("commands.viewport.scaleMustBePositiveNumber"));
	return desktop({ width, height: h }, dpr);
}

export function describeDisplay(display: Display) {
	return `${display.width}x${display.height}${display.dpr === 1 ? "" : ` @${display.dpr}x`}${display.name ? ` (${display.name})` : ""}`;
}
export async function getViewport(
	environment: PageEnvironment,
	json = false,
): Promise<Response> {
	const report = await environment.inspect();
	if (json) return jsonResponse(report);
	const { actual, applied, defaults, differences } = report;
	return {
		ok: true,
		data: [
			`${actual.width}x${actual.height} @${actual.dpr}x`,
			t("commands.viewport.applied", { display: describeDisplay(applied) }),
			t("commands.viewport.newTabs", { value: describeDisplay(defaults) }),
			...(differences.length
				? [
						t("commands.viewport.changed", {
							differences: differences.join(", "),
						}),
					]
				: []),
		].join("\n"),
	};
}
