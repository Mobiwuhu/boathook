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
import { webmDimensions } from "../artifacts/webm.ts";
import { measure } from "../browser/display.ts";
import type { Response } from "../ipc/protocol.ts";
import { jsonResponse } from "../ipc/result.ts";

export const videoUsage = t("commands.video.sessionNameTabTabVideoStart");

type Size = { width: number; height: number };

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
			await rm(current.staging, { recursive: true, force: true });
		} finally {
			if (recording === current) recording = undefined;
		}
	}

	async function start(page: Page, size?: Size): Promise<void> {
		if (recording)
			throw new Error(t("commands.video.videoRecordingAlreadyInProgressStop"));

		const staging = join(directory, `.recording-${randomUUID()}`);
		const current = {
			confirmed: false,
			page,
			startedAt: Date.now(),
			staging,
			started: page.screencast.start({
				path: join(staging, "recording.webm"),
				size,
			}),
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

	async function save(current: Recording, path: string): Promise<SavedVideo> {
		await mkdir(dirname(path), { recursive: true });
		try {
			const capture = await current.started;
			await capture.dispose();
			const staged = Bun.file(join(current.staging, "recording.webm"));
			if (!(await staged.exists()) || staged.size === 0)
				throw new Error(t("commands.video.recordingDidNotProduceVideoFile"));
			const size = await webmDimensions(staged);
			const sizeBytes = await Bun.write(path, staged);
			applyArtifactRetention(directory, VIDEO_ARTIFACT_KIND, retention);
			return {
				path,
				size,
				elapsed: Math.floor((Date.now() - current.startedAt) / 1000),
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
): Promise<Response> {
	try {
		if (shared) {
			await video.start(page);
			if (json) return jsonResponse({ recording: true, shared: true });
			return {
				ok: true,
				data: t("commands.video.videoRecordingStartedAtActiveTrace"),
			};
		}
		const { width, height } = parsedSize ?? (await measure(page)).visual;
		const size = { width: Math.round(width), height: Math.round(height) };
		await video.start(page, size);
		if (json) return jsonResponse({ recording: true, shared: false, size });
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
		const text = t("commands.video.videoSavedS", {
			path: file.path,
			suffix: file.size ? `${file.size.width}x${file.size.height}, ` : "",
			elapsed: file.elapsed,
			value: formatArtifactBytes(file.sizeBytes),
		});
		const response = json
			? jsonResponse({
					text,
					path,
					size: file.size,
					sizeBytes: file.sizeBytes,
					elapsedSeconds: file.elapsed,
				})
			: { ok: true as const, data: text };
		return {
			...response,
			attachments: [
				{
					name: t("commands.video.attachment.video"),
					path,
					contentType: "video/webm",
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
