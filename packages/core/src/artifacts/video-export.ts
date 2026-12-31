import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { t } from "@boathook/i18n";
import { BlobSource, Input, MP4, WEBM } from "mediabunny";
import { releaseDirectory } from "../runtime/executables.ts";
import { writeArtifactFile } from "./store.ts";
import type { Timeline } from "./video-timeline.ts";

export const VIDEO_STOP_TIMEOUT_MS = 40 * 60_000;

type Size = { width: number; height: number };

export async function videoDurationSeconds(
	file: Blob,
): Promise<number | undefined> {
	try {
		using input = new Input({
			source: new BlobSource(file),
			formats: [WEBM],
		});
		const duration = await input.computeDuration();
		if (Number.isFinite(duration) && duration > 0) return duration;
	} catch {
		// The recording clock provides a duration when WebM omits it.
	}
}

export function videoContentType(path: string) {
	return path.toLowerCase().endsWith(".mp4") ? "video/mp4" : "video/webm";
}

export function resolveFfmpeg() {
	const override = process.env.BOATHOOK_FFMPEG?.trim();
	if (override !== undefined) return override ? Bun.which(override) : null;
	const release = releaseDirectory();
	const bundled = release && join(release, "bin", "ffmpeg");
	const name = bundled && existsSync(bundled) ? bundled : "ffmpeg";
	return name ? Bun.which(name) : null;
}

export function requireFfmpeg() {
	const path = resolveFfmpeg();
	if (!path) throw new Error(t("commands.video.ffmpegRequiredForPostProcess"));
	return resolve(path);
}

// A trace can override the requested size. Read the actual track without decoding frames.
export async function videoDimensions(
	file: Blob,
	codec?: "avc" | "vp9",
): Promise<Size | undefined> {
	try {
		using input = new Input({
			source: new BlobSource(file),
			formats: [codec === "avc" ? MP4 : WEBM],
		});
		const [track] = await input.getVideoTracks();
		if (!track || (codec && (await track.getCodec()) !== codec)) return;
		const width = await track.getCodedWidth();
		const height = await track.getCodedHeight();
		if (width > 0 && height > 0) return { width, height };
	} catch {
		// A partial source is still worth saving, but cannot validate an encoded output.
	}
}

type Mp4Export = { ffmpeg: string; title?: string; timeline: Timeline };

function ffmetadata({ title, timeline }: Mp4Export) {
	const escapeValue = (s: string) => s.replace(/[\\=;#\r\n]/g, "\\$&");
	const payload = JSON.stringify({
		v: 2,
		title,
		t: timeline.actionTimestamps,
		actions: timeline.actions.map(({ at, t, kind: k, label: l }) => ({
			at,
			t,
			k,
			l,
		})),
		timelineIncomplete: timeline.timelineIncomplete,
	});
	// FFmpeg treats a newline after even an escaped trailing backslash as a continuation.
	const lines = [";FFMETADATA1", `boathook_actions=${escapeValue(payload)}`];
	if (title) lines.push(`title=${escapeValue(title)}`);
	return new Blob([lines.join("\n")]);
}

export async function exportVideo(options: {
	source: string;
	out: string;
	mp4?: Mp4Export;
	signal?: AbortSignal;
}) {
	const { source, out, mp4, signal } = options;
	const raw = Bun.file(source);
	if (!raw.size)
		throw new Error(t("commands.video.recordingDidNotProduceVideoFile"));
	return writeArtifactFile(
		out,
		async (pending) => {
			if (!mp4)
				return {
					size: await videoDimensions(raw),
					sizeBytes: await Bun.write(pending, raw),
				};
			const child = Bun.spawn(
				[
					mp4.ffmpeg,
					"-nostdin",
					"-v",
					"error",
					"-i",
					resolve(source),
					"-f",
					"ffmetadata",
					"-i",
					"pipe:0",
					"-map",
					"0:v:0",
					"-map_metadata",
					"1",
					"-an",
					"-vf",
					"pad=ceil(iw/2)*2:ceil(ih/2)*2",
					"-c:v",
					"libx264",
					"-preset",
					"veryfast",
					"-crf",
					"28",
					"-pix_fmt",
					"yuv420p",
					"-movflags",
					"+faststart+use_metadata_tags",
					"-f",
					"mp4",
					resolve(pending),
				],
				{
					stdin: ffmetadata(mp4),
					stdout: "ignore",
					stderr: "pipe",
					signal,
					killSignal: "SIGKILL",
					timeout: signal ? undefined : VIDEO_STOP_TIMEOUT_MS,
				},
			);
			const [code, stderr] = await Promise.all([
				child.exited,
				new Response(child.stderr).text(),
			]);
			signal?.throwIfAborted();
			if (code !== 0)
				throw new Error(
					t("commands.video.ffmpegPostProcessFailed", {
						details: stderr.trim().slice(-2000) || String(code),
					}),
				);
			const file = Bun.file(pending);
			const encoded = file.size && (await videoDimensions(file, "avc"));
			if (!encoded)
				throw new Error(t("commands.video.recordingDidNotProduceVideoFile"));
			return { size: encoded, sizeBytes: file.size };
		},
		signal,
	);
}
