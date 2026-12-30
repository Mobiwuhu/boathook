import { randomUUID } from "node:crypto";
import { mkdir, rename, rm } from "node:fs/promises";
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
	attachCursorOverlay,
	type VideoLifecycle,
} from "../artifacts/video-cursor.ts";
import {
	exportVideo,
	requireFfmpeg,
	videoContentType,
	videoDurationSeconds,
} from "../artifacts/video-export.ts";
import {
	RecordingTimeline,
	type Timeline,
} from "../artifacts/video-timeline.ts";
import { measure } from "../browser/display.ts";
import type { Response } from "../ipc/protocol.ts";
import { jsonResponse } from "../ipc/result.ts";
import type { ActionSink } from "../runtime/action.ts";
import type { ActionContext } from "./definitions/definition.ts";

export const videoUsage = t("commands.video.sessionNameTabTabVideoStart");

type Size = { width: number; height: number };

export type StartVideoOptions = {
	fps?: number;
	cursor?: boolean;
	title?: string;
	signal?: AbortSignal;
};

type SavedVideo = {
	size?: Size;
	path: string;
	elapsed: number;
	sizeBytes: number;
	title?: string;
	timeline?: Timeline;
};
type Recording = {
	confirmed: boolean;
	page: Page;
	startedAt: number;
	staging: string;
	title?: string;
	timeline: RecordingTimeline;
	started: ReturnType<typeof begin>;
	finishing?: Promise<SavedVideo>;
};

class ExportFailure extends Error {
	constructor(
		error: unknown,
		readonly original: string,
	) {
		super(
			t("commands.video.originalSaved", {
				message: error instanceof Error ? error.message : String(error),
				path: original,
			}),
		);
	}
}

async function begin(
	page: Page,
	path: string,
	lifecycle: VideoLifecycle,
	onLoad: () => void,
	size?: Size,
	{ signal, fps, cursor: showCursor }: StartVideoOptions = {},
) {
	signal?.throwIfAborted();
	// Get the handle even if the caller stops waiting. Only this recording can roll it back.
	const capture = await lifecycle(() =>
		page.screencast.start({
			path,
			size,
			...(fps === undefined ? {} : { fps }),
		}),
	);
	const listeners = new AsyncDisposableStack();
	try {
		signal?.throwIfAborted();
		await lifecycle(async () => {
			page.on("load", onLoad);
		});
		listeners.defer(() =>
			lifecycle(async () => {
				page.off("load", onLoad);
			}).catch(() => {}),
		);
		signal?.throwIfAborted();
		if (showCursor) {
			const cursor = await attachCursorOverlay(page, lifecycle, signal);
			listeners.defer(cursor.dispose);
		}
		return { capture, listeners };
	} catch (error) {
		await listeners.disposeAsync().catch(() => {});
		await lifecycle(() => capture.dispose()).catch(() => {});
		throw error;
	}
}

export function createVideoState({
	directory = artifactDirectory("videos"),
	retention,
	lifecycle = (run) => run(),
}: {
	directory?: string;
	retention?: string;
	lifecycle?: VideoLifecycle;
} = {}) {
	let recording: Recording | undefined;
	let interrupted = false;

	async function release(current: Recording, keepStaging = false) {
		if (recording === current) recording = undefined;
		if (!keepStaging)
			await rm(current.staging, { recursive: true, force: true }).catch(
				() => {},
			);
	}

	function active() {
		return recording?.confirmed && !recording.finishing ? recording : undefined;
	}

	function bindAction({
		target,
		step,
		effect,
	}: ActionContext): ActionSink | undefined {
		const current = active();
		if (!current || (target !== "session" && target !== current.page)) return;
		const automatic =
			target !== "session" && (effect === "activate" || effect === "change");
		if (!step && !automatic) return;
		return (event) => {
			if (active() === current) current.timeline.confirm(event, step);
		};
	}

	async function start(
		page: Page,
		size?: Size,
		options?: StartVideoOptions,
	): Promise<void> {
		if (recording)
			throw new Error(t("commands.video.videoRecordingAlreadyInProgressStop"));

		const staging = join(directory, `.recording-${randomUUID()}`);
		const startedAt = Date.now();
		const title = options?.title?.trim() || undefined;
		const current: Recording = {
			confirmed: false,
			page,
			startedAt,
			staging,
			...(title ? { title } : {}),
			timeline: new RecordingTimeline(),
			started: begin(
				page,
				join(staging, "recording.webm"),
				lifecycle,
				() => {
					if (active() === current) current.timeline.navigate();
				},
				size,
				options,
			),
		};
		recording = current;
		try {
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

	async function save(
		current: Recording,
		path: string,
		signal?: AbortSignal,
	): Promise<SavedVideo> {
		const elapsedMs = current.timeline.elapsedMs;
		const { capture, listeners } = await current.started;
		// Before dispose the caller can still choose another destination.
		const ffmpeg =
			videoContentType(path) === "video/mp4" ? requireFfmpeg() : undefined;
		await mkdir(dirname(path), { recursive: true });
		signal?.throwIfAborted();
		const source = join(current.staging, "recording.webm");
		let keepStaging = false;
		let saved: SavedVideo;
		try {
			try {
				await lifecycle(() => capture.dispose());
			} finally {
				await listeners.disposeAsync();
			}
			let timeline: Timeline | undefined;
			if (ffmpeg || current.title || current.timeline.annotated) {
				const duration = await videoDurationSeconds(Bun.file(source));
				timeline = current.timeline.snapshot(
					duration ?? Math.max(elapsedMs / 1000, 0.5),
				);
			}
			const result = await exportVideo({
				source,
				out: path,
				signal,
				mp4:
					ffmpeg && timeline
						? { ffmpeg, title: current.title, timeline }
						: undefined,
			});
			saved = {
				path,
				elapsed: Math.floor(elapsedMs / 1000),
				...result,
				...(current.title ? { title: current.title } : {}),
				timeline,
			};
		} catch (error) {
			if (!Bun.file(source).size) throw error;
			const original = defaultArtifactPath(directory, "video-original", "webm");
			try {
				await rename(source, original);
			} catch {
				keepStaging = true;
			}
			throw new ExportFailure(error, resolve(keepStaging ? source : original));
		} finally {
			await release(current, keepStaging);
		}
		applyArtifactRetention(directory, VIDEO_ARTIFACT_KIND, retention);
		return saved;
	}

	async function finish(
		page?: Page,
		out?: string,
		signal?: AbortSignal,
	): Promise<SavedVideo | undefined> {
		const current = recording;
		if (!current || (page && current.page !== page)) return;
		if (current.finishing) return current.finishing;

		const path = out ?? defaultArtifactPath(directory, "video", "webm");
		const finishing = save(current, path, signal);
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
		if (recording !== current) return;
		current.confirmed = false;
		interrupted = true;
		const started = await current.started.catch(() => undefined);
		await started?.listeners.disposeAsync().catch(() => {});
		await release(current);
	}

	return {
		directory,
		start,
		finish,
		interrupt,
		markAction: (label: string) => active()?.timeline.mark(label),
		bindAction,
		status(json = false): Response {
			const current = recording?.confirmed ? recording : undefined;
			const elapsed = current && Math.floor(current.timeline.elapsedMs / 1000);
			if (json) {
				return jsonResponse({
					recording: !!current,
					interrupted,
					startedAt: current?.startedAt,
					elapsedSeconds: elapsed,
				});
			}
			if (elapsed !== undefined) {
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
			...(options?.title?.trim() ? { title: options.title.trim() } : {}),
		};
		if (shared) {
			await video.start(page, undefined, options);
			if (json)
				return jsonResponse({ recording: true, shared: true, ...extras });
			return {
				ok: true,
				data: t("commands.video.videoRecordingStartedAtActiveTrace"),
			};
		}
		const measured = parsedSize ?? (await measure(page)).visual;
		const size = {
			width: Math.round(measured.width),
			height: Math.round(measured.height),
		};
		await video.start(page, size, options);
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

function videoAttachment(path: string) {
	return {
		name: t("commands.video.attachment.video"),
		path,
		contentType: videoContentType(path),
	};
}

export function markVideo(
	video: ReturnType<typeof createVideoState>,
	label: string,
	json = false,
): Response {
	const entry = video.markAction(label);
	if (!entry) {
		return {
			ok: false,
			error: t("commands.video.noVideoRecordingInProgressStart"),
		};
	}
	if (json) return jsonResponse(entry);
	return {
		ok: true,
		data: t("commands.video.videoMarkedS", {
			label: entry.label,
			time: entry.t.toFixed(2),
		}),
	};
}

export async function stopVideo(
	video: ReturnType<typeof createVideoState>,
	out?: string,
	json = false,
	signal?: AbortSignal,
): Promise<Response> {
	try {
		const file = await video.finish(undefined, out, signal);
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
					...(file.title ? { title: file.title } : {}),
					...file.timeline,
				})
			: {
					ok: true as const,
					data: [
						t("commands.video.videoSavedS", {
							path: file.path,
							suffix: file.size
								? `${file.size.width}x${file.size.height}, `
								: "",
							elapsed: file.elapsed,
							value: formatArtifactBytes(file.sizeBytes),
						}),
						file.timeline?.timelineIncomplete &&
							t("commands.video.timelineIncomplete"),
					]
						.filter(Boolean)
						.join("\n"),
				};
		return {
			...response,
			attachments: [videoAttachment(path)],
		};
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return {
			ok: false,
			error: t("commands.video.failedStopVideoRecording", { message }),
			...(error instanceof ExportFailure
				? { attachments: [videoAttachment(error.original)] }
				: {}),
		};
	}
}
