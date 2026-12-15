import type { CDPSession } from "playwright";
import type { StealthOpts } from "./stealth.ts";
import type { DocumentRoot } from "./tabs.ts";

export type Size = { width: number; height: number };
export type Display = Size & {
	name?: string;
	screen: Size;
	dpr: number;
	mobile: boolean;
	touchPoints: number;
	userAgent: string;
};
export type ColorScheme = "dark" | "light" | "no-preference";
export type Media = {
	colorScheme?: ColorScheme;
	reducedMotion?: "reduce" | "no-preference";
};

export function measureMedia(page: DocumentRoot) {
	return page.evaluate(() => ({
		colorScheme: matchMedia("(prefers-color-scheme: dark)").matches
			? ("dark" as const)
			: matchMedia("(prefers-color-scheme: light)").matches
				? ("light" as const)
				: ("no-preference" as const),
		reducedMotion: matchMedia("(prefers-reduced-motion: reduce)").matches
			? ("reduce" as const)
			: ("no-preference" as const),
	}));
}

export async function applyMedia(client: CDPSession, media: Media) {
	const features = [];
	if (media.colorScheme && media.colorScheme !== "no-preference")
		features.push({ name: "prefers-color-scheme", value: media.colorScheme });
	if (media.reducedMotion)
		features.push({
			name: "prefers-reduced-motion",
			value: media.reducedMotion,
		});
	await client.send("Emulation.setEmulatedMedia", { features });
}

export const desktopSize = { width: 1440, height: 900 };

export function desktop(
	size: Size = desktopSize,
	dpr = 1,
	userAgent = "",
): Display {
	return {
		...size,
		screen: size,
		dpr,
		mobile: false,
		touchPoints: 0,
		userAgent,
	};
}

export function measure(page: DocumentRoot) {
	return page.evaluate(() => {
		const visual = window.visualViewport;
		return {
			width: innerWidth,
			height: innerHeight,
			screen: { width: screen.width, height: screen.height },
			dpr: devicePixelRatio,
			touchPoints: navigator.maxTouchPoints,
			userAgent: navigator.userAgent,
			scroll: { x: scrollX, y: scrollY },
			content: {
				width: document.documentElement?.scrollWidth ?? innerWidth,
				height: document.documentElement?.scrollHeight ?? innerHeight,
			},
			visual: {
				width: visual?.width ?? innerWidth,
				height: visual?.height ?? innerHeight,
				x: visual?.offsetLeft ?? 0,
				y: visual?.offsetTop ?? 0,
				scale: visual?.scale ?? 1,
			},
		};
	});
}
export type Measurement = Awaited<ReturnType<typeof measure>>;

// Mobile documents can have a 980px layout viewport or an explicit initial
// scale. Check the emulated display separately from the document layout.
function layoutSize(actual: Measurement, mobile: boolean) {
	if (!mobile) return { width: actual.width, height: actual.height };
	const { width, height, scale } = actual.visual;
	return {
		width: Math.round(width * scale),
		height: Math.round(height * scale),
	};
}
export function differences(display: Display, actual: Measurement) {
	const layout = layoutSize(actual, display.mobile);
	const result: string[] = [];
	for (const key of ["width", "height"] as const) {
		if (display[key] !== layout[key]) result.push(key);
		if (display.screen[key] !== actual.screen[key])
			result.push(`screen.${key}`);
	}
	if (Math.abs(display.dpr - actual.dpr) > 0.00001) result.push("dpr");
	if (display.touchPoints !== actual.touchPoints) result.push("touchPoints");
	if (display.userAgent && display.userAgent !== actual.userAgent)
		result.push("userAgent");
	return result;
}

function platform(ua: string) {
	if (ua.includes("iPhone")) return "iPhone";
	if (ua.includes("iPad")) return "iPad";
	if (ua.includes("Android")) return "Linux armv8l";
	if (ua.includes("Windows")) return "Win32";
	if (ua.includes("Macintosh")) return "MacIntel";
	return "Linux x86_64";
}

function desktopAgent(opts: StealthOpts) {
	const brands = (version: string, other: string) => [
		{ brand: "Chromium", version },
		{ brand: "Google Chrome", version },
		{ brand: "Not-A.Brand", version: other },
	];
	return {
		userAgent: opts.userAgent,
		platform: opts.navigatorPlatform,
		userAgentMetadata: {
			brands: brands(opts.chromeMajor, "8"),
			fullVersionList: brands(opts.chromeFullVersion, "8.0.0.0"),
			platform:
				opts.navigatorPlatform === "MacIntel"
					? "macOS"
					: opts.navigatorPlatform === "Win32"
						? "Windows"
						: "Linux",
			platformVersion: opts.platformVersion,
			architecture: opts.architecture,
			model: "",
			mobile: false,
			bitness: opts.bitness,
			wow64: false,
		},
	};
}

export async function prepareDisplay(client: CDPSession) {
	await client.send("Emulation.setDefaultBackgroundColorOverride", {
		color: { r: 255, g: 255, b: 255, a: 1 },
	});
}

type Metrics = Pick<Display, "width" | "height" | "screen" | "dpr" | "mobile">;

// Chrome restores the calling CDP session's cached metrics after a clipped
// capture, even when a different session changed the visible size. Keep that
// cache separate from the user's selected profile and new-tab defaults.
export class PageDisplay {
	private metrics: Metrics;
	constructor(
		readonly client: CDPSession,
		initial: Display,
	) {
		this.metrics = initial;
	}
	private async write(metrics: Metrics) {
		const { width, height, screen, dpr, mobile } = metrics;
		await this.client.send("Emulation.setDeviceMetricsOverride", {
			width,
			height,
			screenWidth: screen.width,
			screenHeight: screen.height,
			mobile,
			deviceScaleFactor: dpr,
		});
		this.metrics = metrics;
	}
	async syncForCapture(actual: Measurement) {
		const { mobile } = this.metrics;
		const { width, height } = layoutSize(actual, mobile);
		const { screen, dpr } = actual;
		if (
			width !== this.metrics.width ||
			height !== this.metrics.height ||
			screen.width !== this.metrics.screen.width ||
			screen.height !== this.metrics.screen.height ||
			Math.abs(dpr - this.metrics.dpr) > 0.00001
		)
			await this.write({ width, height, screen, dpr, mobile });
	}
	// Clipping in Chromium 153 can leave a classic scrollbar hidden and turn
	// touch emulation off. Reapplying identical metrics alone has no effect.
	async restoreAfterClip(before: Measurement) {
		const { visual, width, height, touchPoints } = before;
		if (
			!this.metrics.mobile &&
			visual.scale === 1 &&
			(width > visual.width || height > visual.height)
		) {
			await this.client.send("Emulation.clearDeviceMetricsOverride");
			await this.write(this.metrics);
		}
		if (touchPoints) await this.touch(touchPoints);
	}
	touch(touchPoints: number) {
		return this.client.send("Emulation.setTouchEmulationEnabled", {
			enabled: touchPoints > 0,
			maxTouchPoints: touchPoints || undefined,
		});
	}
	async apply(display: Display, opts?: StealthOpts) {
		const { client } = this;
		const { touchPoints, userAgent } = display;
		await this.write(display);
		await this.touch(touchPoints);
		await client.send(
			"Emulation.setUserAgentOverride",
			opts && userAgent === opts.userAgent
				? desktopAgent(opts)
				: { userAgent, platform: platform(userAgent) },
		);
	}
}
