import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { t } from "@boathook/i18n";
import type { Page } from "playwright";

export type CursorEventType = "move" | "down" | "up";

export type CursorEvent = {
	t: number;
	x: number;
	y: number;
	type: CursorEventType;
};

export type VideoPostProcessOptions = {
	inputPath: string;
	outputPath: string;
	width: number;
	height: number;
	durationSeconds: number;
	viewport?: { width: number; height: number };
	cursor?: boolean;
	cursorEvents?: CursorEvent[];
	fps?: number;
	ffmpegPath?: string;
};

type PageCursorState = {
	active: boolean;
	onEvent?: (event: { x: number; y: number; type: CursorEventType }) => void;
};

const CURSOR_BINDING = "__boathookRecordPointer";
const cursorPages = new WeakMap<Page, PageCursorState>();

export function resolveFfmpeg(explicit?: string): string | undefined {
	if (explicit !== undefined) return explicit.trim() || undefined;
	if (process.env.BOATHOOK_FFMPEG !== undefined)
		return process.env.BOATHOOK_FFMPEG.trim() || undefined;
	return Bun.which("ffmpeg") ?? undefined;
}

export function videoContentType(path: string): "video/mp4" | "video/webm" {
	return path.toLowerCase().endsWith(".mp4") ? "video/mp4" : "video/webm";
}

export function needsPostProcess(
	path: string,
	options: { cursor?: boolean; fps?: number },
): boolean {
	return (
		path.toLowerCase().endsWith(".mp4") ||
		Boolean(options.cursor) ||
		options.fps !== undefined
	);
}

// Install a read-only window pointer listener that forwards coordinates to Node
// without injecting any DOM nodes into the page.
function installCursorListeners(bindingName: string): void {
	const g = window as unknown as Record<string, unknown>;
	g.__boathookCursorActive = true;
	if (g.__boathookCursorListenerInstalled) return;
	g.__boathookCursorListenerInstalled = true;
	let lastMove = 0;
	let pendingMove: { x: number; y: number } | undefined;
	let moveTimer: ReturnType<typeof setTimeout> | undefined;
	const dispatch = (type: string, x: number, y: number) => {
		if (!g.__boathookCursorActive) return;
		const send = g[bindingName];
		if (typeof send !== "function") return;
		try {
			send({ type, x, y });
		} catch {}
	};
	const emit = (type: string, e: PointerEvent) => {
		if (!g.__boathookCursorActive) return;
		const x = Math.round(e.clientX);
		const y = Math.round(e.clientY);
		if (type === "move") {
			const now = performance.now();
			const remaining = 30 - (now - lastMove);
			if (remaining > 0) {
				pendingMove = { x, y };
				if (moveTimer === undefined) {
					moveTimer = setTimeout(() => {
						moveTimer = undefined;
						if (!pendingMove) return;
						const next = pendingMove;
						pendingMove = undefined;
						lastMove = performance.now();
						dispatch("move", next.x, next.y);
					}, remaining);
				}
				return;
			}
			pendingMove = undefined;
			if (moveTimer !== undefined) {
				clearTimeout(moveTimer);
				moveTimer = undefined;
			}
			lastMove = now;
			dispatch("move", x, y);
			return;
		}
		pendingMove = undefined;
		if (moveTimer !== undefined) {
			clearTimeout(moveTimer);
			moveTimer = undefined;
		}
		dispatch(type, x, y);
	};
	window.addEventListener("pointermove", (e) => emit("move", e), {
		capture: true,
		passive: true,
	});
	window.addEventListener("pointerdown", (e) => emit("down", e), {
		capture: true,
		passive: true,
	});
	window.addEventListener("pointerup", (e) => emit("up", e), {
		capture: true,
		passive: true,
	});
}

function deactivateCursorListeners(): void {
	(window as unknown as Record<string, unknown>).__boathookCursorActive = false;
}

export async function attachCursorTracker(
	page: Page,
	onEvent: (event: { x: number; y: number; type: CursorEventType }) => void,
	withPageLifetime?: <T>(run: () => T) => Promise<Awaited<T>>,
): Promise<() => Promise<void>> {
	let state = cursorPages.get(page);
	if (!state) {
		state = { active: true, onEvent };
		cursorPages.set(page, state);
		const register = async () => {
			await page.exposeBinding(
				CURSOR_BINDING,
				(
					_source,
					payload: { x?: unknown; y?: unknown; type?: unknown } | undefined,
				) => {
					const current = cursorPages.get(page);
					if (!current?.active || !current.onEvent || !payload) return;
					const { x, y, type } = payload;
					if (
						typeof x === "number" &&
						typeof y === "number" &&
						Number.isFinite(x) &&
						Number.isFinite(y) &&
						(type === "move" || type === "down" || type === "up")
					) {
						current.onEvent({ x, y, type });
					}
				},
			);
			await page.addInitScript(installCursorListeners, CURSOR_BINDING);
		};
		try {
			if (withPageLifetime) await withPageLifetime(register);
			else await register();
		} catch (error) {
			cursorPages.delete(page);
			throw error;
		}
	} else {
		state.active = true;
		state.onEvent = onEvent;
	}

	// Activate on the already-loaded document in the main world so the listener
	// sees the wrapped exposeBinding function, matching addInitScript on navigations.
	try {
		await page.evaluate(installCursorListeners, CURSOR_BINDING, {
			isolatedContext: false,
		});
	} catch {
		// Page may be mid-navigation; addInitScript covers the incoming document.
	}

	return async () => {
		const current = cursorPages.get(page);
		if (current) {
			current.active = false;
			current.onEvent = undefined;
		}
		try {
			if (!page.isClosed()) {
				await page.evaluate(deactivateCursorListeners, undefined, {
					isolatedContext: false,
				});
			}
		} catch {
			// Ignore teardown errors on closing or navigated pages.
		}
	};
}

function blendPixel(
	buf: Buffer,
	width: number,
	height: number,
	x: number,
	y: number,
	r: number,
	g: number,
	b: number,
	a: number,
) {
	if (x < 0 || y < 0 || x >= width || y >= height || a <= 0) return;
	const idx = (y * width + x) * 4;
	const srcA = a / 255;
	const dstA = (buf[idx + 3] ?? 0) / 255;
	const outA = srcA + dstA * (1 - srcA);
	if (outA <= 0) return;
	buf[idx] = Math.round(
		(r * srcA + (buf[idx] ?? 0) * dstA * (1 - srcA)) / outA,
	);
	buf[idx + 1] = Math.round(
		(g * srcA + (buf[idx + 1] ?? 0) * dstA * (1 - srcA)) / outA,
	);
	buf[idx + 2] = Math.round(
		(b * srcA + (buf[idx + 2] ?? 0) * dstA * (1 - srcA)) / outA,
	);
	buf[idx + 3] = Math.round(outA * 255);
}

function drawCircle(
	buf: Buffer,
	width: number,
	height: number,
	cx: number,
	cy: number,
	radius: number,
	r: number,
	g: number,
	b: number,
	maxAlpha: number,
) {
	const x0 = Math.max(0, Math.floor(cx - radius - 1));
	const x1 = Math.min(width - 1, Math.ceil(cx + radius + 1));
	const y0 = Math.max(0, Math.floor(cy - radius - 1));
	const y1 = Math.min(height - 1, Math.ceil(cy + radius + 1));
	for (let y = y0; y <= y1; y++) {
		for (let x = x0; x <= x1; x++) {
			const dist = Math.hypot(x - cx, y - cy);
			if (dist <= radius + 0.8) {
				const edge =
					dist <= radius - 0.8 ? 1 : Math.max(0, (radius + 0.8 - dist) / 1.6);
				blendPixel(
					buf,
					width,
					height,
					x,
					y,
					r,
					g,
					b,
					Math.round(maxAlpha * edge),
				);
			}
		}
	}
}

function drawRing(
	buf: Buffer,
	width: number,
	height: number,
	cx: number,
	cy: number,
	radius: number,
	thickness: number,
	r: number,
	g: number,
	b: number,
	maxAlpha: number,
) {
	const outer = radius + thickness / 2;
	const inner = Math.max(0, radius - thickness / 2);
	const x0 = Math.max(0, Math.floor(cx - outer - 1));
	const x1 = Math.min(width - 1, Math.ceil(cx + outer + 1));
	const y0 = Math.max(0, Math.floor(cy - outer - 1));
	const y1 = Math.min(height - 1, Math.ceil(cy + outer + 1));
	for (let y = y0; y <= y1; y++) {
		for (let x = x0; x <= x1; x++) {
			const dist = Math.hypot(x - cx, y - cy);
			if (dist >= inner - 0.8 && dist <= outer + 0.8) {
				let cov = 1;
				if (dist < inner + 0.8)
					cov = Math.min(cov, (dist - (inner - 0.8)) / 1.6);
				if (dist > outer - 0.8) cov = Math.min(cov, (outer + 0.8 - dist) / 1.6);
				if (cov > 0)
					blendPixel(
						buf,
						width,
						height,
						x,
						y,
						r,
						g,
						b,
						Math.round(maxAlpha * cov),
					);
			}
		}
	}
}

function cursorPositionAt(
	events: CursorEvent[],
	tMs: number,
	scaleX: number,
	scaleY: number,
): { x: number; y: number; down: boolean } | undefined {
	let prev: CursorEvent | undefined;
	for (let i = 0; i < events.length; i++) {
		const ev = events[i];
		if (!ev) continue;
		if (ev.t <= tMs) {
			prev = ev;
		} else {
			if (!prev) return;
			const dt = ev.t - prev.t;
			if (dt > 0 && dt < 600) {
				const frac = (tMs - prev.t) / dt;
				return {
					x: (prev.x + (ev.x - prev.x) * frac) * scaleX,
					y: (prev.y + (ev.y - prev.y) * frac) * scaleY,
					down: prev.type === "down",
				};
			}
			return {
				x: prev.x * scaleX,
				y: prev.y * scaleY,
				down: prev.type === "down",
			};
		}
	}
	if (!prev) return;
	return {
		x: prev.x * scaleX,
		y: prev.y * scaleY,
		down: prev.type === "down",
	};
}

function renderCursorOverlayFrame(
	buf: Buffer,
	width: number,
	height: number,
	tMs: number,
	events: CursorEvent[],
	downs: CursorEvent[],
	scaleX: number,
	scaleY: number,
) {
	buf.fill(0);
	for (let k = 3; k >= 1; k--) {
		const pt = cursorPositionAt(events, tMs - k * 80, scaleX, scaleY);
		if (pt) {
			drawCircle(
				buf,
				width,
				height,
				pt.x,
				pt.y,
				4.5 - k * 0.7,
				255,
				59,
				48,
				70 - k * 15,
			);
		}
	}
	for (const d of downs) {
		const age = tMs - d.t;
		if (age >= 0 && age <= 550) {
			const progress = age / 550;
			const cx = d.x * scaleX;
			const cy = d.y * scaleY;
			const radius = 10 + progress * 26;
			drawCircle(
				buf,
				width,
				height,
				cx,
				cy,
				radius,
				255,
				59,
				48,
				Math.round((1 - progress) * 75),
			);
			drawRing(
				buf,
				width,
				height,
				cx,
				cy,
				radius,
				3.2,
				255,
				59,
				48,
				Math.round((1 - progress) * 235),
			);
		}
	}
	const cur = cursorPositionAt(events, tMs, scaleX, scaleY);
	if (cur) {
		const coreR = cur.down ? 9.5 : 8;
		drawCircle(
			buf,
			width,
			height,
			cur.x + 1.5,
			cur.y + 2,
			coreR + 2.5,
			0,
			0,
			0,
			85,
		);
		drawCircle(
			buf,
			width,
			height,
			cur.x,
			cur.y,
			coreR + 2.2,
			255,
			255,
			255,
			245,
		);
		drawCircle(buf, width, height, cur.x, cur.y, coreR, 255, 59, 48, 225);
	}
}

export async function postProcessVideo(
	options: VideoPostProcessOptions,
): Promise<{ sizeBytes: number; size: { width: number; height: number } }> {
	const isMp4 = options.outputPath.toLowerCase().endsWith(".mp4");
	const events = options.cursor ? (options.cursorEvents ?? []) : [];
	const overlayActive = Boolean(options.cursor) && events.length > 0;
	const targetFps = options.fps ?? (overlayActive ? 6 : undefined);

	if (!isMp4 && !overlayActive && targetFps === undefined) {
		return {
			sizeBytes: await Bun.write(
				options.outputPath,
				Bun.file(options.inputPath),
			),
			size: { width: options.width, height: options.height },
		};
	}

	const ffmpeg = resolveFfmpeg(options.ffmpegPath);
	if (!ffmpeg) {
		throw new Error(t("commands.video.ffmpegRequiredForPostProcess"));
	}

	const ext = isMp4 ? "mp4" : "webm";
	const stagedOut = join(dirname(options.inputPath), `processed.${ext}`);

	// H.264 yuv420p requires even dimensions.
	const targetWidth = isMp4 ? Math.max(2, options.width & ~1) : options.width;
	const targetHeight = isMp4
		? Math.max(2, options.height & ~1)
		: options.height;

	const args: string[] = ["-y", "-v", "error", "-i", options.inputPath];

	if (overlayActive && targetFps) {
		args.push(
			"-f",
			"rawvideo",
			"-pix_fmt",
			"rgba",
			"-s",
			`${targetWidth}x${targetHeight}`,
			"-r",
			String(targetFps),
			"-i",
			"pipe:0",
		);
		const scalePart =
			targetWidth !== options.width || targetHeight !== options.height
				? `,scale=${targetWidth}:${targetHeight}`
				: "";
		args.push(
			"-filter_complex",
			`[0:v]fps=${targetFps}${scalePart}[base];[base][1:v]overlay=0:0:shortest=1`,
		);
	} else {
		const filters: string[] = [];
		if (targetFps) filters.push(`fps=${targetFps}`);
		if (targetWidth !== options.width || targetHeight !== options.height)
			filters.push(`scale=${targetWidth}:${targetHeight}`);
		if (filters.length > 0) args.push("-vf", filters.join(","));
	}

	if (isMp4) {
		args.push(
			"-c:v",
			"libx264",
			"-preset",
			"veryfast",
			"-crf",
			"28",
			"-pix_fmt",
			"yuv420p",
			"-movflags",
			"+faststart",
			"-an",
			stagedOut,
		);
	} else {
		args.push(
			"-c:v",
			"libvpx",
			"-crf",
			"30",
			"-b:v",
			"0",
			"-deadline",
			"realtime",
			"-cpu-used",
			"6",
			"-an",
			stagedOut,
		);
	}

	const child = spawn(ffmpeg, args, {
		stdio: [overlayActive ? "pipe" : "ignore", "ignore", "pipe"],
	});

	let stderr = "";
	child.stderr?.on("data", (chunk: Buffer) => {
		if (stderr.length < 4000) stderr += chunk.toString("utf8");
	});

	const exitPromise = new Promise<number | null>((resolveExit, rejectExit) => {
		child.on("error", rejectExit);
		child.on("close", resolveExit);
	});

	if (overlayActive && targetFps && child.stdin) {
		const scaleX = targetWidth / (options.viewport?.width || targetWidth);
		const scaleY = targetHeight / (options.viewport?.height || targetHeight);
		const downs = events.filter((e) => e.type === "down");
		const totalFrames = Math.max(
			1,
			Math.ceil(Math.max(options.durationSeconds, 0.25) * targetFps) + 2,
		);
		const frameBuf = Buffer.alloc(targetWidth * targetHeight * 4);
		let brokenPipe = false;
		child.stdin.on("error", () => {
			brokenPipe = true;
		});

		for (let f = 0; f < totalFrames; f++) {
			if (brokenPipe) break;
			renderCursorOverlayFrame(
				frameBuf,
				targetWidth,
				targetHeight,
				(f / targetFps) * 1000,
				events,
				downs,
				scaleX,
				scaleY,
			);
			if (!child.stdin.write(frameBuf)) {
				await new Promise<void>((res) => child.stdin?.once("drain", res));
			}
		}
		if (!brokenPipe) child.stdin.end();
	}

	const code = await exitPromise;
	if (code !== 0) {
		throw new Error(
			t("commands.video.ffmpegPostProcessFailed", {
				details: stderr.trim() || String(code),
			}),
		);
	}

	const produced = Bun.file(stagedOut);
	if (!(await produced.exists()) || produced.size === 0) {
		throw new Error(t("commands.video.recordingDidNotProduceVideoFile"));
	}
	return {
		sizeBytes: await Bun.write(options.outputPath, produced),
		size: { width: targetWidth, height: targetHeight },
	};
}
