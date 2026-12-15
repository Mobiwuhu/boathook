import { isDeepStrictEqual } from "node:util";
import { CommandError } from "@boathook/plugin-sdk";
import type { ElementHandle, Locator, Page } from "playwright";
import {
	type Measurement,
	measure,
	type PageDisplay,
	type Size,
} from "./display.ts";
import { type DocumentHandle, sameDocument } from "./snapshot-history.ts";

type Point = { x: number; y: number };
type Bounds = Size & Point;
export type CaptureOptions = {
	path: string;
	viewport: boolean;
	locator?: Locator;
};
const maxHeight = 16_384;
// The pinned Bun runtime has Image.metadata, ahead of the workspace typings.
const { Image } = Bun as typeof Bun & {
	Image: new (bytes: Uint8Array) => { metadata(): Promise<Size> };
};

function bounds(m: Measurement, viewport: boolean, element?: Bounds | null) {
	if (element) {
		const x = Math.max(0, Math.floor(element.x + m.scroll.x));
		const y = Math.max(0, Math.floor(element.y + m.scroll.y));
		const width = Math.ceil(element.x + m.scroll.x + element.width) - x;
		const height = Math.ceil(element.y + m.scroll.y + element.height) - y;
		if (width <= 0 || height <= 0)
			throw new Error("The selected element has no visible area.");
		return { kind: "element", css: { x, y, width, height } };
	}
	if (viewport || m.content.height > maxHeight) {
		const { width, height, x, y } = m.visual;
		return {
			kind: "viewport",
			css: { x: m.scroll.x + x, y: m.scroll.y + y, width, height },
			truncated: !viewport,
		};
	}
	return { kind: "full", css: { x: 0, y: 0, ...m.content } };
}

type Source = {
	handle: DocumentHandle | ElementHandle<HTMLElement | SVGElement>;
	before: Measurement;
	element?: Bounds | null;
};
async function unchanged(page: Page, { before, handle, element }: Source) {
	if (!isDeepStrictEqual(before, await measure(page).catch(() => null)))
		return false;
	// The original node must still be attached, even if a clone occupies the same box.
	if ("boundingBox" in handle)
		return isDeepStrictEqual(
			element,
			await handle.boundingBox().catch(() => null),
		);
	return sameDocument(handle);
}

// Keep one original node or document per page, independently of the DOM snapshot.
export class PageImages {
	constructor(private readonly display: PageDisplay) {}
	private latest?: Source & {
		id: string;
		css: Bounds;
		pixels: Size;
	};

	private async read(
		path: string,
		before: Measurement,
		kind: string,
		css: Bounds,
		signal?: AbortSignal,
	) {
		signal?.throwIfAborted();
		await this.display.syncForCapture(before);
		signal?.throwIfAborted();
		const clipped = kind !== "viewport";
		try {
			const { data } = await this.display.client.send(
				"Page.captureScreenshot",
				{
					format: /\.jpe?g$/i.test(path) ? "jpeg" : "png",
					captureBeyondViewport: clipped,
					clip: clipped ? { ...css, scale: 1 } : undefined,
				},
			);
			return Buffer.from(data, "base64");
		} finally {
			// Chromium 153 clears touch emulation when unwinding a clipped
			// capture. Restore the measured count even if the caller cancelled.
			if (clipped && before.touchPoints)
				await this.display.touch(before.touchPoints);
		}
	}
	// Diagnostic images must not invalidate a user's last coordinate source.
	async save(
		page: Page,
		{ path, viewport }: Pick<CaptureOptions, "path" | "viewport">,
		signal?: AbortSignal,
	) {
		const before = await measure(page);
		const { kind, css } = bounds(before, viewport);
		const bytes = await this.read(path, before, kind, css, signal);
		signal?.throwIfAborted();
		await Bun.write(path, bytes);
		return bytes;
	}
	async take(page: Page, options: CaptureOptions, signal?: AbortSignal) {
		const { path, viewport, locator } = options;
		const handle = locator
			? await locator.elementHandle({ timeout: 1500 })
			: await page.evaluateHandle(() => ({ doc: document }));
		if (!handle) throw new Error("Screenshot target disappeared.");
		try {
			const before = await measure(page);
			const element =
				"boundingBox" in handle ? await handle.boundingBox() : undefined;
			if (locator && !element)
				throw new Error("Screenshot target has no visible box.");
			const { kind, css, truncated } = bounds(before, viewport, element);
			const bytes = await this.read(path, before, kind, css, signal);
			const { width, height } = await new Image(bytes).metadata();
			const pixels = { width, height };
			const source = { before, handle, element };
			const stable = await unchanged(page, source);
			signal?.throwIfAborted();
			await Bun.write(path, bytes);
			signal?.throwIfAborted();
			const screenshotId = crypto.randomUUID();
			const old = this.latest;
			this.latest = stable
				? { id: screenshotId, ...source, css, pixels }
				: undefined;
			await old?.handle.dispose().catch(() => {});
			return {
				screenshotId,
				usable: stable,
				kind,
				css,
				pixels,
				truncated,
				scroll: before.scroll,
				visual: before.visual,
				dpr: before.dpr,
			};
		} finally {
			if (this.latest?.handle !== handle)
				await handle.dispose().catch(() => {});
		}
	}

	async point(page: Page, id: string, point: Point): Promise<Point> {
		const saved = this.latest;
		if (!saved || saved.id !== id || !(await unchanged(page, saved)))
			throw new CommandError(
				"STALE_SCREENSHOT",
				"The screenshot, page or geometry changed. Take a new screenshot before using its coordinates.",
				2,
			);
		const {
			css,
			pixels,
			before: { scroll, visual },
		} = saved;
		const x = css.x - scroll.x + (point.x * css.width) / pixels.width;
		const y = css.y - scroll.y + (point.y * css.height) / pixels.height;
		if (
			!Number.isFinite(x) ||
			!Number.isFinite(y) ||
			point.x < 0 ||
			point.y < 0 ||
			point.x >= pixels.width ||
			point.y >= pixels.height ||
			x < visual.x ||
			y < visual.y ||
			x >= visual.x + visual.width ||
			y >= visual.y + visual.height
		)
			throw new CommandError(
				"OUTSIDE_VIEWPORT",
				"Choose a visible pixel or scroll and capture again.",
				2,
			);
		return { x, y };
	}
}
