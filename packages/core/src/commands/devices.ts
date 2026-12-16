import { devices } from "playwright";
import type { Display } from "../browser/display.ts";
import { jsonResponse, type Response } from "../ipc/result.ts";

// A mobile browser's viewport excludes its toolbars. Emulate the full display
// in Chromium. Desktop profiles retain separate browser and monitor sizes.
const profiles = Object.entries(devices)
	.map(([name, device]): Display & { name: string } => {
		// Patchright ships the optional screen in the catalog but omits it from DeviceDescriptor.
		const { screen = device.viewport } = device as typeof device & {
			screen?: typeof device.viewport;
		};
		const { width, height } = device.isMobile ? screen : device.viewport;
		return {
			name,
			width,
			height,
			screen,
			dpr: device.deviceScaleFactor,
			mobile: device.isMobile,
			touchPoints: device.hasTouch ? 5 : 0,
			userAgent: device.userAgent,
		};
	})
	.sort((a, b) => a.name.localeCompare(b.name));

export function deviceProfile(name: string) {
	return profiles.find(
		(profile) => profile.name.toLowerCase() === name.toLowerCase(),
	);
}

export function describeDevice(name: string, json = false): Response {
	const device = deviceProfile(name);
	if (!device)
		return {
			ok: false,
			error: `Device "${name}" not found. Run boathook devices list.`,
		};
	if (json) return jsonResponse(device);
	return {
		ok: true,
		data: [
			`Device: ${device.name}`,
			`Viewport: ${device.width}x${device.height}`,
			`Screen: ${device.screen.width}x${device.screen.height}`,
			`Scale: ${device.dpr}x`,
			`Mobile: ${device.mobile}`,
			`Touch points: ${device.touchPoints}`,
			`User Agent: ${device.userAgent}`,
			`Usage: boathook --session NAME viewport set --device "${device.name}"`,
		].join("\n"),
	};
}

export function listDevices(name: string, json = false): Response {
	const matches = profiles.filter((profile) =>
		profile.name.toLowerCase().includes(name.toLowerCase()),
	);
	if (json) return jsonResponse(matches);
	return {
		ok: true,
		data: [
			`Available devices (${matches.length}):`,
			...matches.map(
				(d) =>
					`  ${d.name.padEnd(32)} ${d.width}x${d.height} @${d.dpr}x${d.mobile ? " (mobile)" : ""}`,
			),
		].join("\n"),
	};
}
