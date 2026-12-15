import { isDeepStrictEqual } from "node:util";
import { CommandError } from "@boathook/plugin-sdk";
import type { ElementHandle, Locator, Page } from "playwright";
import { type Annotation, annotateImage } from "../artifacts/annotation.ts";
import { writeArtifact } from "../artifacts/store.ts";
import { comparePixels, decodePng } from "../artifacts/visual-diff.ts";
import {
	type Measurement,
	measure,
	type PageDisplay,
	type Size,
} from "./display.ts";
import { type DocumentHandle, sameDocument } from "./snapshot-history.ts";

type Point = { x: number; y: number };
type Bounds = Size & Point;
type ImageFormat = "png" | "jpeg";
type CaptureScope = { viewport: boolean; locator?: Locator };
export type CaptureOptions = CaptureScope & {
	path: string;
	format?: ImageFormat;
	quality?: number;
	changeThreshold?: number;
	annotations?: Annotation[];
	verify?: () => Promise<void>;
};
const maxHeight = 16_384;
// The pinned Bun runtime has Image.metadata, ahead of the workspace typings.
const { Image } = Bun as typeof Bun & {
	Image: new (
		bytes: Uint8Array,
	) => {
		metadata(): Promise<Size>;
		jpeg(options?: { quality?: number }): { bytes(): Promise<Uint8Array> };
	};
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
		// Unclipped PNGs include classic scrollbar gutters. Hit testing still
		// rejects those pixels against the smaller, visible content rectangle.
		const { x, y } = m.visual;
		const { width, height } = m.visual.scale === 1 ? m : m.visual;
		return {
			kind: "viewport",
			css: { x: m.scroll.x + x, y: m.scroll.y + y, width, height },
			truncated: !viewport,
		};
	}
	return { kind: "full", css: { x: 0, y: 0, ...m.content } };
}

type Capture = ReturnType<typeof bounds>;

type Source = {
	handle: DocumentHandle | ElementHandle<HTMLElement | SVGElement>;
	before: Measurement;
	element?: Bounds | null;
};

async function sameSource(current: Source, saved: Source) {
	if ("boundingBox" in saved.handle) {
		if (!("boundingBox" in current.handle)) return false;
		return saved.handle
			.evaluate((el, other) => el === other, current.handle)
			.catch(() => false);
	}
	return !("boundingBox" in current.handle) && sameDocument(saved.handle);
}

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
		scope: string;
		url: string;
		baseline?: Uint8Array;
	};

	private async read(
		format: ImageFormat,
		before: Measurement,
		{ kind, css }: Capture,
		quality?: number,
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
					format,
					...(quality !== undefined && { quality }),
					captureBeyondViewport: clipped,
					clip: clipped ? { ...css, scale: 1 } : undefined,
				},
			);
			return Buffer.from(data, "base64");
		} finally {
			if (clipped) await this.display.restoreAfterClip(before);
		}
	}
	// Diagnostic images must not invalidate a user's last coordinate source.
	async save(
		page: Page,
		{ path, viewport }: Pick<CaptureOptions, "path" | "viewport">,
		signal?: AbortSignal,
	) {
		const before = await measure(page);
		const geometry = bounds(before, viewport);
		const bytes = await this.read(
			/\.jpe?g$/i.test(path) ? "jpeg" : "png",
			before,
			geometry,
			undefined,
			signal,
		);
		signal?.throwIfAborted();
		await Bun.write(path, bytes);
		return bytes;
	}
	private async source<T>(
		page: Page,
		{ viewport, locator }: CaptureScope,
		run: (source: Source, capture: Capture) => Promise<T>,
	) {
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
			return await run(
				{ before, handle, element },
				bounds(before, viewport, element),
			);
		} finally {
			if (this.latest?.handle !== handle)
				await handle.dispose().catch(() => {});
		}
	}

	async sample(page: Page, options: CaptureScope, signal?: AbortSignal) {
		return this.source(page, options, async (source, geometry) => {
			const bytes = await this.read(
				"png",
				source.before,
				geometry,
				undefined,
				signal,
			);
			signal?.throwIfAborted();
			if (!(await unchanged(page, source)))
				throw new Error("Screenshot target changed during capture.");
			return { bytes, ...geometry };
		});
	}

	async take(page: Page, options: CaptureOptions, signal?: AbortSignal) {
		const {
			path,
			changeThreshold,
			quality,
			annotations,
			format = /\.jpe?g$/i.test(path) ? "jpeg" : "png",
		} = options;
		return this.source(page, options, async (source, geometry) => {
			const { before } = source;
			const { css } = geometry;
			const url = page.url();
			const scope = JSON.stringify([
				geometry,
				before.dpr,
				format,
				quality,
				!!annotations,
			]);
			const lossless =
				changeThreshold !== undefined || annotations !== undefined;
			const bytes = await this.read(
				lossless ? "png" : format,
				before,
				geometry,
				lossless ? undefined : quality,
				signal,
			);
			const { width, height } = await new Image(bytes).metadata();
			const pixels = { width, height };
			const stable = page.url() === url && (await unchanged(page, source));
			if (annotations && !stable)
				throw new Error("Screenshot target changed while annotating.");
			const receipt = {
				...geometry,
				pixels,
				scroll: before.scroll,
				visual: before.visual,
				dpr: before.dpr,
				format,
			};
			let pixelChangeRatio = 1;
			const old = this.latest;
			if (
				changeThreshold !== undefined &&
				stable &&
				old?.baseline &&
				old.scope === scope &&
				old.url === url &&
				(await sameSource(source, old))
			) {
				const diff = comparePixels(decodePng(bytes), decodePng(old.baseline), {
					colorTolerance: 0,
					requireSameSize: true,
				});
				pixelChangeRatio = diff.diffPixels / diff.totalPixels;
				if (pixelChangeRatio <= changeThreshold) {
					signal?.throwIfAborted();
					return {
						...receipt,
						changed: false as const,
						pixelChangeRatio,
						threshold: changeThreshold,
						usable: false,
					};
				}
			}
			const marked =
				annotations &&
				annotateImage(
					bytes,
					css,
					annotations.map((entry) => ({
						...entry,
						box: {
							...entry.box,
							x: entry.box.x + before.scroll.x,
							y: entry.box.y + before.scroll.y,
						},
					})),
				);
			const png = marked?.bytes ?? bytes;
			const output =
				lossless && format === "jpeg"
					? await new Image(png).jpeg({ quality }).bytes()
					: png;
			signal?.throwIfAborted();
			await writeArtifact(path, output, signal, options.verify);
			signal?.throwIfAborted();
			const screenshotId = crypto.randomUUID();
			this.latest = stable
				? {
						id: screenshotId,
						...source,
						css,
						pixels,
						scope,
						url,
						baseline: changeThreshold === undefined ? undefined : bytes,
					}
				: undefined;
			await old?.handle.dispose().catch(() => {});
			return {
				...receipt,
				screenshotId,
				usable: stable,
				annotations: marked?.annotations,
				...(changeThreshold === undefined
					? {}
					: {
							changed: true as const,
							pixelChangeRatio,
							threshold: changeThreshold,
						}),
			};
		});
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
