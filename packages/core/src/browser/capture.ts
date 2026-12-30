import { isDeepStrictEqual } from "node:util";
import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import type { ElementHandle, Locator, Page } from "playwright";
import { type Annotation, annotateImage } from "../artifacts/annotation.ts";
import { writeArtifact } from "../artifacts/store.ts";
import { driverCall } from "../runtime/timeout.ts";
import {
	type Measurement,
	measure,
	type PageDisplay,
	type Size,
} from "./display.ts";
import { type DocumentHandle, sameDocument } from "./document.ts";
import { driverOptions, optionalDriverWait } from "./driver.ts";

type Point = { x: number; y: number };
type Bounds = Size & Point;
type Encoding = { format: "png" | "jpeg"; optimizeForSpeed?: boolean };
type CaptureScope = { viewport: boolean; locator?: Locator };
export type CaptureOptions = CaptureScope & {
	path: string;
	annotations?: Annotation[];
	verify?: () => Promise<void>;
};
const maxHeight = 16_384;
const paintWaitMs = 250;
// Faster lossless encoding produces larger files. Keep diagnostic uploads compact.
const fastPng = { format: "png", optimizeForSpeed: true } as const;
// The pinned Bun runtime has Image.metadata, ahead of the workspace typings.
const { Image } = Bun as typeof Bun & {
	Image: new (
		bytes: Uint8Array,
	) => {
		metadata(): Promise<Size>;
		jpeg(): { bytes(): Promise<Uint8Array> };
	};
};

function bounds(m: Measurement, viewport: boolean, element?: Bounds | null) {
	if (element) {
		const x = Math.max(0, Math.floor(element.x + m.scroll.x));
		const y = Math.max(0, Math.floor(element.y + m.scroll.y));
		const width = Math.ceil(element.x + m.scroll.x + element.width) - x;
		const height = Math.ceil(element.y + m.scroll.y + element.height) - y;
		if (width <= 0 || height <= 0)
			throw new Error(t("browser.capture.selectedElementHasNoVisibleArea"));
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

// The first callback runs before paint. A second one leaves a rendering
// opportunity between reads. A throttled page may not run either callback.
function waitForPaint(page: Page, signal?: AbortSignal) {
	return optionalDriverWait(paintWaitMs, async (options) => {
		const frame = await page.waitForFunction(
			() =>
				new Promise<boolean>((ready) => {
					requestAnimationFrame(() => requestAnimationFrame(() => ready(true)));
				}),
			undefined,
			{ ...options, signal: signal ?? options.signal },
		);
		await frame.dispose();
	});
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
		page: Page,
		encoding: Encoding,
		before: Measurement,
		{ kind, css }: Capture,
		signal?: AbortSignal,
	) {
		signal?.throwIfAborted();
		await this.display.syncForCapture(before, signal);
		signal?.throwIfAborted();
		const clipped = kind !== "viewport";
		let bytes: Buffer;
		try {
			// This long-lived session bypasses the managed Page. Even a lost
			// transport reply must let the display owner restore a clipped capture.
			const capture = () =>
				driverCall(signal, () =>
					this.display.client.send(
						"Page.captureScreenshot",
						{
							...encoding,
							captureBeyondViewport: clipped,
							clip: clipped ? { ...css, scale: 1 } : undefined,
						},
						driverOptions(),
					),
				);
			// Chromium may have no surface for a frame during a resize. Only repeat
			// this read on an explicit refusal, within the original command budget.
			const { data } = await capture().catch(async (error: unknown) => {
				if (
					!(error instanceof Error) ||
					!error.message.endsWith(
						"Protocol error (Page.captureScreenshot): Unable to capture screenshot",
					)
				)
					throw error;
				signal?.throwIfAborted();
				await waitForPaint(page, signal);
				return capture();
			});
			bytes = Buffer.from(data, "base64");
		} finally {
			if (clipped) await this.display.restoreAfterClip(before);
		}
		signal?.throwIfAborted();
		// After a scaled or clipped capture, Chrome can still hit-test child
		// frames using the capture coordinates until it paints the restored view.
		if ((clipped || before.dpr !== 1) && page.frames().length > 1)
			await driverCall(signal, () => waitForPaint(page, signal));
		return bytes;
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
			page,
			{ format: /\.jpe?g$/i.test(path) ? "jpeg" : "png" },
			before,
			geometry,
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
			? await locator.elementHandle(driverOptions())
			: await page.evaluateHandle(() => ({ doc: document }));
		if (!handle)
			throw new Error(t("browser.capture.screenshotTargetDisappeared"));
		try {
			const before = await measure(page);
			const element =
				"boundingBox" in handle ? await handle.boundingBox() : undefined;
			if (locator && !element)
				throw new Error(t("browser.capture.screenshotTargetHasNoVisibleBox"));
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
				page,
				fastPng,
				source.before,
				geometry,
				signal,
			);
			signal?.throwIfAborted();
			if (!(await unchanged(page, source)))
				throw new Error(
					t("browser.capture.screenshotTargetChangedDuringCapture"),
				);
			return { bytes, ...geometry };
		});
	}

	async take(page: Page, options: CaptureOptions, signal?: AbortSignal) {
		const { path, annotations } = options;
		const format = /\.jpe?g$/i.test(path) ? "jpeg" : "png";
		return this.source(page, options, async (source, geometry) => {
			const { before } = source;
			const { css } = geometry;
			const url = page.url();
			const bytes = await this.read(
				page,
				annotations || format === "png" ? fastPng : { format },
				before,
				geometry,
				signal,
			);
			const { width, height } = await new Image(bytes).metadata();
			const pixels = { width, height };
			const stable = page.url() === url && (await unchanged(page, source));
			if (annotations && !stable)
				throw new Error(
					t("browser.capture.screenshotTargetChangedWhileAnnotating"),
				);
			const receipt = {
				...geometry,
				pixels,
				scroll: before.scroll,
				visual: before.visual,
				dpr: before.dpr,
				format,
			};
			const old = this.latest;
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
			const image = marked?.bytes ?? bytes;
			const output =
				annotations && format === "jpeg"
					? await new Image(image).jpeg().bytes()
					: image;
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
					}
				: undefined;
			await old?.handle.dispose().catch(() => {});
			return {
				...receipt,
				screenshotId,
				usable: stable,
				annotations: marked?.annotations,
			};
		});
	}

	async point(page: Page, id: string, point: Point): Promise<Point> {
		const saved = this.latest;
		if (!saved || saved.id !== id || !(await unchanged(page, saved)))
			throw new CommandError(
				"STALE_SCREENSHOT",
				t("browser.capture.screenshotPageOrGeometryChangedTake"),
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
				t("browser.capture.chooseVisiblePixelOrScrollAnd"),
				2,
			);
		return { x, y };
	}
}
