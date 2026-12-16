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
		invalid(
			"Specify a size, --device or --preset. They are mutually exclusive.",
		);
	if (device !== undefined)
		return (
			deviceProfile(device) ??
			invalid(`Unknown device: "${device}". Run boathook devices list.`)
		);
	if (preset !== undefined) {
		if (!Object.hasOwn(presets, preset))
			invalid(`Unknown preset: "${preset}". Use mobile, tablet or desktop.`);
		return {
			...desktop(presets[preset as keyof typeof presets]),
			name: preset,
		};
	}
	const dimensions =
		height === undefined ? size?.split(/[xX]/) : [size, height];
	if (dimensions?.length !== 2)
		invalid("Expected WxH or separate width and height.");
	const [width, h] = dimensions.map((value) => Number(value));
	if (
		!dimensions.every((value) => /^\d+$/.test(value ?? "")) ||
		!width ||
		!h ||
		width > 10_000_000 ||
		h > 10_000_000
	)
		invalid("Width and height must be positive integers up to 10000000.");
	const dpr = Number(scale ?? 1);
	if (
		!Number.isFinite(dpr) ||
		dpr <= 0 ||
		!/^(?:\d+\.?\d*|\.\d+)$/.test(scale ?? "1")
	)
		invalid("Scale must be a positive number.");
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
			`Applied: ${describeDisplay(applied)}`,
			`New tabs: ${describeDisplay(defaults)}`,
			...(differences.length ? [`Changed: ${differences.join(", ")}`] : []),
		].join("\n"),
	};
}
