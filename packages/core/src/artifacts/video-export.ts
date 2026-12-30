import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { t } from "@boathook/i18n";
import { BlobSource, Input, MP4, WEBM } from "mediabunny";
import { releaseDirectory } from "../runtime/executables.ts";
import { writeArtifactFile } from "./store.ts";

type Size = { width: number; height: number };

export type ActionEventKind = "click" | "key" | "nav" | "cmd";

export type ActionEvent = {
	t: number;
	kind: ActionEventKind;
};

/**
 * Convert raw recording-relative action events (ms) into settled post-action
 * timestamps (seconds, 2 decimals) suitable for MP4 container metadata.
 */
export function computeActionTimestamps(
	events: ActionEvent[],
	durationSeconds: number,
): number[] {
	if (events.length === 0 || !Number.isFinite(durationSeconds)) return [];
	const maxSec = Math.max(0.1, durationSeconds - 0.1);
	const maxMs = maxSec * 1000;
	const sorted = events
		.filter((ev) => Number.isFinite(ev.t) && ev.t >= 0)
		.sort((a, b) => a.t - b.t);
	if (sorted.length === 0) return [];

	type Cluster = { startMs: number; endMs: number; kind: ActionEventKind };
	const clusters: Cluster[] = [];
	for (const ev of sorted) {
		const prev = clusters[clusters.length - 1];
		const gapLimit = ev.kind === "key" ? 1200 : ev.kind === "click" ? 400 : 0;
		if (
			prev &&
			prev.kind === ev.kind &&
			gapLimit > 0 &&
			ev.t - prev.endMs <= gapLimit
		) {
			prev.endMs = ev.t;
		} else {
			clusters.push({ startMs: ev.t, endMs: ev.t, kind: ev.kind });
		}
	}

	const rawSeconds: number[] = [];
	for (let i = 0; i < clusters.length; i++) {
		const cluster = clusters[i];
		if (!cluster) continue;
		const next = clusters[i + 1];
		const settleOffset =
			cluster.kind === "cmd" ? 250 : cluster.kind === "nav" ? 400 : 500;
		let targetMs = cluster.endMs + settleOffset;
		if (next && next.startMs > cluster.endMs + 150) {
			targetMs = Math.min(targetMs, next.startMs - 100);
		}
		targetMs = Math.max(100, Math.min(targetMs, maxMs));
		rawSeconds.push(Math.round(targetMs / 10) / 100);
	}

	rawSeconds.sort((a, b) => a - b);
	const deduped: number[] = [];
	for (const ts of rawSeconds) {
		const last = deduped[deduped.length - 1];
		if (last !== undefined && ts - last < 0.8) {
			deduped[deduped.length - 1] = ts;
		} else {
			deduped.push(ts);
		}
	}
	return deduped;
}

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
		// Fall back to wall-clock elapsed time when container omits duration.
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

export async function exportVideo(options: {
	source: string;
	out: string;
	ffmpeg?: string;
	signal?: AbortSignal;
	actionTimestamps?: number[];
}) {
	const { source, out, ffmpeg, signal, actionTimestamps } = options;
	const raw = Bun.file(source);
	if (!raw.size)
		throw new Error(t("commands.video.recordingDidNotProduceVideoFile"));
	const mp4 = videoContentType(out) === "video/mp4";
	return writeArtifactFile(
		out,
		async (pending) => {
			if (!mp4)
				return {
					size: await videoDimensions(raw),
					sizeBytes: await Bun.write(pending, raw),
				};
			if (!ffmpeg)
				throw new Error(t("commands.video.ffmpegRequiredForPostProcess"));
			const hasActions = Boolean(actionTimestamps?.length);
			const child = Bun.spawn(
				[
					ffmpeg,
					"-nostdin",
					"-v",
					"error",
					"-i",
					resolve(source),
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
					hasActions ? "+faststart+use_metadata_tags" : "+faststart",
					...(hasActions && actionTimestamps
						? [
								"-metadata",
								`boathook_actions=${JSON.stringify({ v: 1, t: actionTimestamps })}`,
							]
						: []),
					"-f",
					"mp4",
					resolve(pending),
				],
				{
					stdin: "ignore",
					stdout: "ignore",
					stderr: "pipe",
					signal,
					killSignal: "SIGKILL",
					timeout: signal ? undefined : 60000,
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
