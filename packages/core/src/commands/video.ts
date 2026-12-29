import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { t } from "@boathook/i18n";
import type { Page } from "playwright";
import {
	applyArtifactRetention,
	artifactDirectory,
	defaultArtifactPath,
	formatArtifactBytes,
	listArtifactFiles,
	VIDEO_ARTIFACT_KIND,
} from "../artifacts/store.ts";
import {
	attachCursorTracker,
	type CursorEvent,
	needsPostProcess,
	postProcessVideo,
	resolveFfmpeg,
	videoContentType,
} from "../artifacts/video-postprocess.ts";
import { webmMetadata } from "../artifacts/webm.ts";
import { measure } from "../browser/display.ts";
import type { Response } from "../ipc/protocol.ts";
import { jsonResponse } from "../ipc/result.ts";

export const videoUsage = t("commands.video.sessionNameTabTabVideoStart");

type Size = { width: number; height: number };

export type StartVideoOptions = {
	fps?: number;
	cursor?: boolean;
	withPageLifetime?: <T>(run: () => T) => Promise<Awaited<T>>;
};

type SavedVideo = {
	size?: Size;
	path: string;
	elapsed: number;
	sizeBytes: number;
};
type Recording = {
	confirmed: boolean;
	page: Page;
	startedAt: number;
	staging: string;
	started: ReturnType<Page["screencast"]["start"]>;
	requestedSize?: Size;
	viewport?: Size;
	fps?: number;
	cursor?: boolean;
	cursorEvents?: CursorEvent[];
	detachCursor?: () => Promise<void>;
	finishing?: Promise<SavedVideo>;
};

export function createVideoState({
	directory = artifactDirectory("videos"),
	retention,
}: {
	directory?: string;
	retention?: string;
} = {}) {
	let recording: Recording | undefined;
	let interrupted = false;

	async function release(current: Recording): Promise<void> {
		try {
			await current.detachCursor?.();
		} catch {
			// Best-effort cursor listener cleanup.
		}
		try {
			await rm(current.staging, { recursive: true, force: true });
		} finally {
			if (recording === current) recording = undefined;
		}
	}

	async function start(
		page: Page,
		size?: Size,
		options?: StartVideoOptions & { viewport?: Size },
	): Promise<void> {
		if (recording)
			throw new Error(t("commands.video.videoRecordingAlreadyInProgressStop"));

		const cursor = Boolean(options?.cursor);
		const fps = options?.fps;
		if ((cursor || fps !== undefined) && !resolveFfmpeg()) {
			throw new Error(t("commands.video.ffmpegRequiredForPostProcess"));
		}

		const staging = join(directory, `.recording-${randomUUID()}`);
		const startedAt = Date.now();
		const cursorEvents: CursorEvent[] | undefined = cursor ? [] : undefined;
		const current: Recording = {
			confirmed: false,
			page,
			startedAt,
			staging,
			requestedSize: size,
			viewport: options?.viewport,
			fps,
			cursor,
			cursorEvents,
			started: page.screencast.start({
				path: join(staging, "recording.webm"),
				size,
			}),
		};
		recording = current;
		try {
			if (cursor && cursorEvents) {
				current.detachCursor = await attachCursorTracker(
					page,
					(ev) => {
						cursorEvents.push({
							t: Date.now() - current.startedAt,
							x: ev.x,
							y: ev.y,
							type: ev.type,
						});
					},
					options?.withPageLifetime,
				);
			}
			await current.started;
			if (recording === current) {
				current.confirmed = true;
				interrupted = false;
			}
		} catch (error) {
			await release(current);
			throw error;
		}
	}

	async function save(current: Recording, path: string): Promise<SavedVideo> {
		const postProcess = needsPostProcess(path, {
			cursor: current.cursor,
			fps: current.fps,
		});
		if (postProcess && !resolveFfmpeg()) {
			throw new Error(t("commands.video.ffmpegRequiredForPostProcess"));
		}
		await mkdir(dirname(path), { recursive: true });
		try {
			const capture = await current.started;
			await capture.dispose();
			await current.detachCursor?.();
			current.detachCursor = undefined;
			const stagedPath = join(current.staging, "recording.webm");
			const staged = Bun.file(stagedPath);
			if (!(await staged.exists()) || staged.size === 0)
				throw new Error(t("commands.video.recordingDidNotProduceVideoFile"));
			const meta = await webmMetadata(staged);
			let size =
				meta.width && meta.height
					? { width: meta.width, height: meta.height }
					: undefined;
			const elapsedMs = Math.max(0, Date.now() - current.startedAt);
			const elapsed = Math.floor(elapsedMs / 1000);
			let sizeBytes: number;
			if (postProcess) {
				const resolvedSize = size ?? current.requestedSize ?? current.viewport;
				if (!resolvedSize) {
					throw new Error(t("commands.video.recordingDidNotProduceVideoFile"));
				}
				const result = await postProcessVideo({
					inputPath: stagedPath,
					outputPath: path,
					width: resolvedSize.width,
					height: resolvedSize.height,
					durationSeconds:
						meta.durationSeconds ?? Math.max(elapsedMs / 1000, 0.5),
					viewport: current.viewport ?? resolvedSize,
					cursor: current.cursor,
					cursorEvents: current.cursorEvents,
					fps: current.fps,
				});
				sizeBytes = result.sizeBytes;
				size = result.size;
			} else {
				sizeBytes = await Bun.write(path, staged);
			}
			applyArtifactRetention(directory, VIDEO_ARTIFACT_KIND, retention);
			return {
				path,
				size,
				elapsed,
				sizeBytes,
			};
		} finally {
			await release(current);
		}
	}

	async function finish(
		page?: Page,
		out?: string,
	): Promise<SavedVideo | undefined> {
		const current = recording;
		if (!current || (page && current.page !== page)) return;
		if (current.finishing) return current.finishing;

		const path = out ?? defaultArtifactPath(directory, "video", "webm");
		const finishing = save(current, path);
		current.finishing = finishing;
		try {
			return await finishing;
		} catch (error) {
			delete current.finishing;
			throw error;
		}
	}

	async function interrupt(page: Page): Promise<void> {
		const current = recording;
		if (current?.page !== page) return;
		if (current.finishing) {
			try {
				await current.finishing;
				return;
			} catch {
				// A manually closed page can disappear before Screencast saves its file.
			}
		}
		if (recording && recording !== current) return;
		interrupted = true;
		await release(current);
	}

	return {
		directory,
		start,
		finish,
		interrupt,
		status(json = false): Response {
			if (json) {
				const startedAt = recording?.confirmed
					? recording.startedAt
					: undefined;
				return jsonResponse({
					recording: startedAt !== undefined,
					interrupted,
					startedAt,
					elapsedSeconds:
						startedAt === undefined
							? undefined
							: Math.floor((Date.now() - startedAt) / 1000),
				});
			}
			if (recording?.confirmed) {
				const elapsed = Math.floor((Date.now() - recording.startedAt) / 1000);
				return {
					ok: true,
					data: t("commands.video.videoRecordingInProgressSElapsed", {
						elapsed,
					}),
				};
			}
			return {
				ok: true,
				data: interrupted
					? t("commands.video.videoRecordingInterruptedBecauseItsTab")
					: t("commands.video.noVideoRecordingActive"),
			};
		},
	};
}

export function parseVideoSize(value: string): Size | undefined {
	const match = /^(\d+)x(\d+)$/.exec(value);
	if (!match) return;
	const width = Number(match[1]);
	const height = Number(match[2]);
	if (
		Number.isSafeInteger(width) &&
		Number.isSafeInteger(height) &&
		width > 0 &&
		height > 0
	)
		return { width, height };
}

export function parseVideoFps(value: string): number | undefined {
	if (!/^\d+$/.test(value)) return;
	const fps = Number(value);
	if (Number.isSafeInteger(fps) && fps >= 1 && fps <= 60) return fps;
}

export function listVideos(directory: string, json = false): Response {
	const videos = listArtifactFiles(directory, VIDEO_ARTIFACT_KIND);
	if (json) return jsonResponse(videos);
	if (videos.length === 0)
		return { ok: true, data: t("commands.video.noVideosFound") };
	const lines = videos.map(
		(v) =>
			`${v.name}  ${formatArtifactBytes(v.sizeBytes)}  ${new Date(v.mtimeMs).toISOString()}`,
	);
	return {
		ok: true,
		data: t("commands.video.list", {
			count: videos.length,
			entries: lines.join("\n"),
		}),
	};
}
export async function startVideo(
	video: ReturnType<typeof createVideoState>,
	page: Page,
	parsedSize?: Size,
	shared = false,
	json = false,
	options?: StartVideoOptions,
): Promise<Response> {
	try {
		const extras = {
			...(options?.fps !== undefined ? { fps: options.fps } : {}),
			...(options?.cursor ? { cursor: true } : {}),
		};
		if (shared) {
			const viewport = options?.cursor
				? await measure(page).then((m) => ({
						width: Math.round(m.visual.width),
						height: Math.round(m.visual.height),
					}))
				: undefined;
			await video.start(page, undefined, { ...options, viewport });
			if (json)
				return jsonResponse({ recording: true, shared: true, ...extras });
			return {
				ok: true,
				data: t("commands.video.videoRecordingStartedAtActiveTrace"),
			};
		}
		const measured =
			!parsedSize || options?.cursor ? (await measure(page)).visual : undefined;
		const viewport = measured
			? {
					width: Math.round(measured.width),
					height: Math.round(measured.height),
				}
			: undefined;
		const size = parsedSize ?? viewport;
		if (!size)
			throw new Error(t("commands.video.recordingDidNotProduceVideoFile"));
		await video.start(page, size, { ...options, viewport });
		if (json)
			return jsonResponse({ recording: true, shared: false, size, ...extras });
		return {
			ok: true,
			data: t("commands.video.videoRecordingStartedXUseSession", {
				width: size.width,
				height: size.height,
			}),
		};
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return {
			ok: false,
			error: t("commands.video.failedStartVideoRecording", { message }),
		};
	}
}

export async function stopVideo(
	video: ReturnType<typeof createVideoState>,
	out?: string,
	json = false,
): Promise<Response> {
	try {
		const file = await video.finish(undefined, out);
		if (!file)
			return {
				ok: false,
				error: t("commands.video.noVideoRecordingInProgressStart"),
			};
		const path = resolve(file.path);
		const response = json
			? jsonResponse({
					path,
					size: file.size,
					sizeBytes: file.sizeBytes,
					elapsedSeconds: file.elapsed,
				})
			: {
					ok: true as const,
					data: t("commands.video.videoSavedS", {
						path: file.path,
						suffix: file.size ? `${file.size.width}x${file.size.height}, ` : "",
						elapsed: file.elapsed,
						value: formatArtifactBytes(file.sizeBytes),
					}),
				};
		return {
			...response,
			attachments: [
				{
					name: t("commands.video.attachment.video"),
					path,
					contentType: videoContentType(path),
				},
			],
		};
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return {
			ok: false,
			error: t("commands.video.failedStopVideoRecording", { message }),
		};
	}
}
