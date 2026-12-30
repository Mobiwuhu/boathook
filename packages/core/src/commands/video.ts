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
	attachPageLoadTracker,
	type VideoLifecycle,
} from "../artifacts/video-cursor.ts";
import {
	type ActionEntry,
	type ActionEvent,
	type ActionEventKind,
	computeActionEntries,
	exportVideo,
	requireFfmpeg,
	videoContentType,
	videoDurationSeconds,
} from "../artifacts/video-export.ts";
import { measure } from "../browser/display.ts";
import type { Response } from "../ipc/protocol.ts";
import { jsonResponse } from "../ipc/result.ts";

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
	actionTimestamps?: number[];
	actions?: ActionEntry[];
};
type Recording = {
	confirmed: boolean;
	page: Page;
	startedAt: number;
	staging: string;
	title?: string;
	actionEvents: ActionEvent[];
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
	onAction: (kind: ActionEventKind, label?: string) => void,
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
	let nav: { dispose: () => Promise<void> } | undefined;
	try {
		signal?.throwIfAborted();
		nav = await attachPageLoadTracker(page, lifecycle, (label) =>
			onAction("nav", label),
		);
		signal?.throwIfAborted();
		const cursor = showCursor
			? await attachCursorOverlay(page, lifecycle, signal, onAction)
			: undefined;
		return { capture, cursor, nav };
	} catch (error) {
		await nav?.dispose().catch(() => {});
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

	function markAction(label: string): { t: number; label: string } | undefined {
		if (!recording?.confirmed) return;
		const clean = label.replace(/\s+/g, " ").trim().slice(0, 64);
		if (!clean) return;
		const tMs = Math.max(0, Date.now() - recording.startedAt);
		recording.actionEvents.push({
			t: tMs,
			at: tMs,
			kind: "mark",
			label: clean,
		});
		return { t: Math.round(tMs / 10) / 100, label: clean };
	}

	function recordAction(
		page: Page,
		kind: ActionEventKind = "cmd",
		label?: string,
		startedAtMs?: number,
	): void {
		if (!recording?.confirmed || recording.page !== page) return;
		const now = Date.now();
		const t = Math.max(0, now - recording.startedAt);
		const at =
			startedAtMs !== undefined
				? Math.max(0, Math.min(t, startedAtMs - recording.startedAt))
				: undefined;
		recording.actionEvents.push({
			t,
			...(at !== undefined ? { at } : {}),
			kind,
			...(label ? { label } : {}),
		});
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
		const actionEvents: ActionEvent[] = [];
		const pushAction = (kind: ActionEventKind, label?: string) => {
			actionEvents.push({
				t: Math.max(0, Date.now() - startedAt),
				kind,
				...(label ? { label } : {}),
			});
		};
		const title = options?.title?.trim() || undefined;
		const current: Recording = {
			confirmed: false,
			page,
			startedAt,
			staging,
			...(title ? { title } : {}),
			actionEvents,
			started: begin(
				page,
				join(staging, "recording.webm"),
				lifecycle,
				pushAction,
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
		const { capture, cursor, nav } = await current.started;
		// Before dispose the caller can still choose another destination.
		const ffmpeg =
			videoContentType(path) === "video/mp4" ? requireFfmpeg() : undefined;
		await mkdir(dirname(path), { recursive: true });
		signal?.throwIfAborted();
		const source = join(current.staging, "recording.webm");
		const elapsedMs = Math.max(0, Date.now() - current.startedAt);
		let keepStaging = false;
		let saved: SavedVideo;
		try {
			try {
				await lifecycle(() => capture.dispose());
			} finally {
				await nav?.dispose();
				await cursor?.dispose();
			}
			const isMp4 = videoContentType(path) === "video/mp4";
			const hasExplicitAnnotations =
				Boolean(current.title) ||
				current.actionEvents.some(
					(ev) => ev.kind === "step" || ev.kind === "mark",
				);
			const includeActions = isMp4 || hasExplicitAnnotations;
			const sourceDuration = includeActions
				? await videoDurationSeconds(Bun.file(source))
				: undefined;
			const durationSeconds = sourceDuration ?? Math.max(elapsedMs / 1000, 0.5);
			const actions = includeActions
				? computeActionEntries(current.actionEvents, durationSeconds)
				: [];
			const actionTimestamps = actions.map((entry) => entry.t);
			const result = await exportVideo({
				source,
				out: path,
				ffmpeg,
				signal,
				title: current.title,
				actions: actions.length > 0 ? actions : undefined,
			});
			saved = {
				path,
				elapsed: Math.floor(elapsedMs / 1000),
				...result,
				...(current.title ? { title: current.title } : {}),
				...(actionTimestamps.length > 0 ? { actionTimestamps, actions } : {}),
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
		interrupted = true;
		const started = await current.started.catch(() => undefined);
		await started?.nav?.dispose().catch(() => {});
		await started?.cursor?.dispose().catch(() => {});
		await release(current);
	}

	return {
		directory,
		start,
		finish,
		interrupt,
		markAction,
		recordAction,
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
	const clean = label.replace(/\s+/g, " ").trim();
	if (!clean) {
		return {
			ok: false,
			error: t("commands.video.markLabelRequired"),
		};
	}
	const entry = video.markAction(clean);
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
					...(file.actionTimestamps?.length
						? {
								actionTimestamps: file.actionTimestamps,
								actions: file.actions,
							}
						: {}),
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
