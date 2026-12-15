import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Page } from "playwright";
import {
	applyArtifactRetention,
	artifactDirectory,
	cleanArtifacts,
	defaultArtifactPath,
	formatArtifactBytes,
	listArtifactFiles,
	VIDEO_ARTIFACT_KIND,
} from "../artifacts/store.ts";
import { measure } from "../browser/display.ts";
import type { Response } from "../ipc/protocol.ts";
import { jsonResponse } from "../ipc/result.ts";

export const videoUsage = `boathook --session NAME [--tab TAB] video start [--size <WxH>]
boathook --session NAME video stop [--out <path>]
boathook --session NAME video status
boathook --session NAME video list
boathook --session NAME video clean [--older-than <duration>] [--dry-run]

Record the selected tab to WebM. Closing the tab through boathook or stopping
the session saves an active recording to the session artifacts/videos directory.

Flags:
  --size <WxH>   Video resolution (default: measured visual viewport in CSS pixels)
  --out <path>   Output path for the video file (default: the session artifacts/videos directory)
  --older-than   Delete only videos older than the given duration
  --dry-run      Preview cleanup candidates without deleting them`;

type Size = { width: number; height: number };
type SavedVideo = { path: string; elapsed: number; sizeBytes: number };
type Recording = {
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

	async function start(page: Page, size: Size): Promise<void> {
		if (recording)
			throw new Error(
				"Video recording already in progress. Stop it first with 'boathook --session NAME video stop'.",
			);

		const staging = join(directory, `.recording-${randomUUID()}`);
		const current = {
			page,
			startedAt: Date.now(),
			staging,
			started: page.screencast.start({
				path: join(staging, "recording.webm"),
				size,
			}),
		};
		recording = current;
		interrupted = false;
		try {
			await current.started;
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
				throw new Error("The recording did not produce a video file.");
			const sizeBytes = await Bun.write(path, staged);
			applyArtifactRetention(directory, VIDEO_ARTIFACT_KIND, retention);
			return {
				path,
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
		status() {
			if (recording) {
				const elapsed = Math.floor((Date.now() - recording.startedAt) / 1000);
				return `Video recording in progress (${elapsed}s elapsed)`;
			}
			return interrupted
				? "Video recording interrupted because its tab closed."
				: "No video recording active.";
		},
	};
}

function parseSize(value: string): Size | undefined {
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
	if (videos.length === 0) return { ok: true, data: "No videos found." };
	const lines = videos.map(
		(v) =>
			`${v.name}  ${formatArtifactBytes(v.sizeBytes)}  ${new Date(v.mtimeMs).toISOString()}`,
	);
	return {
		ok: true,
		data: `${videos.length} video(s):\n${lines.join("\n")}`,
	};
}
export async function handleVideo(
	video: ReturnType<typeof createVideoState>,
	args: string[],
	resources: {
		json?: boolean;
		withPage: (run: (page: Page) => Promise<Response>) => Promise<Response>;
		withContext: (run: () => Promise<Response>) => Promise<Response>;
	},
): Promise<Response> {
	const subcommand = args[0];
	if (!subcommand) return { ok: false, error: `Usage: ${videoUsage}` };

	if (subcommand === "status") return { ok: true, data: video.status() };

	if (subcommand === "list") return listVideos(video.directory, resources.json);

	if (subcommand === "clean") {
		return cleanArtifacts(args.slice(1), {
			dir: video.directory,
			kind: VIDEO_ARTIFACT_KIND,
			json: resources.json,
		});
	}

	if (subcommand === "start") {
		const index = args.indexOf("--size");
		const value = index < 0 ? undefined : args[index + 1];
		const parsedSize = value === undefined ? undefined : parseSize(value);
		if (index >= 0 && !parsedSize) {
			return {
				ok: false,
				error: `Invalid size format: '${value ?? ""}'. Expected WxH (e.g. 1280x720).`,
			};
		}
		return resources.withPage(async (page) => {
			try {
				const { width, height } = parsedSize ?? (await measure(page)).visual;
				const size = { width: Math.round(width), height: Math.round(height) };
				await video.start(page, size);
				return {
					ok: true,
					data: `Video recording started (${size.width}x${size.height}). Use 'boathook --session NAME video stop --out video.webm' to save.`,
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return {
					ok: false,
					error: `Failed to start video recording: ${message}`,
				};
			}
		});
	}

	if (subcommand === "stop") {
		const index = args.indexOf("--out");
		const out = index < 0 ? undefined : args[index + 1];
		if (index >= 0 && !out)
			return { ok: false, error: "Missing path for --out." };
		return resources.withContext(async () => {
			try {
				const file = await video.finish(undefined, out);
				return file
					? {
							ok: true,
							data: `Video saved to ${file.path} (${file.elapsed}s, ${formatArtifactBytes(file.sizeBytes)})`,
						}
					: {
							ok: false,
							error:
								"No video recording in progress. Start one with 'boathook --session NAME video start'.",
						};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return {
					ok: false,
					error: `Failed to stop video recording: ${message}`,
				};
			}
		});
	}

	return {
		ok: false,
		error: `Unknown video subcommand: '${subcommand}'. Use start, stop, status, list, or clean.`,
	};
}
