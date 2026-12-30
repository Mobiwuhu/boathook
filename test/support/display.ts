import { mock } from "bun:test";
import { EventEmitter } from "node:events";
import type { CDPSession, Page } from "playwright";
import type { Measurement } from "../../packages/core/src/browser/display.ts";
import { documentFixture } from "./refs.ts";

// A deliberately stale driver cache and an independently measurable document.
export function displayFixture(frameCount = 1) {
	const size = { width: 1440, height: 900 };
	const actual: Measurement = {
		...size,
		screen: { ...size },
		dpr: 1,
		touchPoints: 0,
		userAgent: "Desktop",
		scroll: { x: 0, y: 0 },
		content: { width: 1440, height: 1000 },
		visual: { ...size, x: 0, y: 0, scale: 1 },
	};
	const doc = documentFixture();
	const element = { x: 10, y: 25, width: 80, height: 40 };
	const count = mock(async () => 1);
	const boundingBox = mock(async () => ({ ...element }));
	const locator = mock(() => ({
		count,
		elementHandle: async () => ({ boundingBox, dispose: async () => {} }),
	}));
	const methods = {
		frames: () => Array.from({ length: frameCount }, () => ({})),
		isClosed: () => false,
		url: () => "http://fixture.test/",
		evaluate: mock(async () => structuredClone(actual)),
		evaluateHandle: mock(async () => doc),
		viewportSize: mock((): typeof size | null => size),
		locator,
	};
	const send = mock(
		async (method: string, params: Record<string, unknown> = {}) => {
			const { width, height, deviceScaleFactor, screenWidth, screenHeight } =
				params;
			switch (method) {
				case "Emulation.setDeviceMetricsOverride":
					Object.assign(actual, {
						width,
						height,
						dpr: deviceScaleFactor,
						screen: { width: screenWidth, height: screenHeight },
					});
					Object.assign(actual.visual, { width, height });
					break;
				case "Emulation.setTouchEmulationEnabled":
					actual.touchPoints = Number(params.maxTouchPoints ?? 0);
					break;
				case "Emulation.setUserAgentOverride":
					actual.userAgent = String(params.userAgent || "Desktop");
					break;
				// Valid 1x1 PNG. Coordinate tests must use the encoded size, even when it differs from CSS.
				case "Page.captureScreenshot":
					return {
						data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFAAH/VscvDQAAAABJRU5ErkJggg==",
					};
			}
			return {};
		},
	);
	const client = Object.assign(new EventEmitter(), {
		send,
	}) as unknown as CDPSession;
	return {
		actual,
		doc,
		element,
		count,
		boundingBox,
		methods,
		page: methods as unknown as Page,
		client,
		send,
	};
}
