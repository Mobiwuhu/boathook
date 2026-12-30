import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { t } from "@boathook/i18n";
import { BlobSource, Input, MP4, WEBM } from "mediabunny";
import { releaseDirectory } from "../runtime/executables.ts";
import { writeArtifactFile } from "./store.ts";

type Size = { width: number; height: number };

export type ActionEventKind = "click" | "key" | "nav" | "cmd" | "mark" | "step";

export type ActionEvent = {
	t: number;
	at?: number;
	kind: ActionEventKind;
	label?: string;
};

export type ActionEntry = {
	at: number;
	t: number;
	kind: ActionEventKind;
	label: string;
};

function defaultActionLabel(kind: ActionEventKind): string {
	switch (kind) {
		case "click":
			return "click";
		case "key":
			return "type";
		case "nav":
			return "navigate";
		case "cmd":
			return "action";
		case "mark":
			return "mark";
		case "step":
			return "step";
	}
}

function isSelectorStyleClick(label: string): boolean {
	return /^click\s+[#.[@]/.test(label);
}

function isSemanticKind(kind: ActionEventKind): boolean {
	return kind === "step" || kind === "mark";
}

function chooseMergedLabel(
	prev: ActionEntry,
	next: ActionEntry,
): { kind: ActionEventKind; label: string } {
	// Explicit model/user semantic labels (`--step` or `video mark`) always win.
	if (isSemanticKind(next.kind)) return { kind: next.kind, label: next.label };
	if (isSemanticKind(prev.kind)) return { kind: prev.kind, label: prev.label };
	// Prefer a human-readable browser click label ("click + New Rule") over a raw CSS/ref selector ("click #btn-new-rule").
	if (
		prev.kind === "click" &&
		prev.label !== "click" &&
		next.kind === "cmd" &&
		isSelectorStyleClick(next.label)
	) {
		return { kind: prev.kind, label: prev.label };
	}
	if (
		next.kind === "click" &&
		next.label !== "click" &&
		prev.kind === "cmd" &&
		isSelectorStyleClick(prev.label)
	) {
		return { kind: next.kind, label: next.label };
	}
	// Prefer explicit command labels ("type #rule-name", "select #priority", "goto /demo") over generic input events.
	if (prev.kind === "cmd" && next.kind !== "cmd" && prev.label !== "action") {
		return { kind: prev.kind, label: prev.label };
	}
	if (next.kind === "cmd" && next.label !== "action") {
		return { kind: next.kind, label: next.label };
	}
	if (next.label && next.label !== defaultActionLabel(next.kind)) {
		return { kind: next.kind, label: next.label };
	}
	return { kind: prev.kind, label: prev.label };
}

/**
 * Convert raw recording-relative action events (ms) into settled post-action
 * entries (trigger `at` + settled `t` in seconds, plus sanitized action label).
 */
export function computeActionEntries(
	events: ActionEvent[],
	durationSeconds: number,
): ActionEntry[] {
	if (events.length === 0 || !Number.isFinite(durationSeconds)) return [];
	const maxSec = Math.max(0.1, durationSeconds - 0.1);
	const maxMs = maxSec * 1000;
	const sorted = events
		.filter((ev) => Number.isFinite(ev.t) && ev.t >= 0)
		.sort((a, b) => a.t - b.t);
	if (sorted.length === 0) return [];

	type Cluster = {
		startMs: number;
		endMs: number;
		kind: ActionEventKind;
		label?: string;
	};
	const clusters: Cluster[] = [];
	for (const ev of sorted) {
		const prev = clusters[clusters.length - 1];
		const gapLimit = ev.kind === "key" ? 1200 : ev.kind === "click" ? 400 : 0;
		const evStart =
			ev.at !== undefined && Number.isFinite(ev.at) && ev.at >= 0
				? Math.min(ev.at, ev.t)
				: ev.t;
		if (
			prev &&
			prev.kind === ev.kind &&
			gapLimit > 0 &&
			ev.t - prev.endMs <= gapLimit
		) {
			prev.endMs = ev.t;
			if (!prev.label && ev.label) prev.label = ev.label;
		} else {
			clusters.push({
				startMs: evStart,
				endMs: ev.t,
				kind: ev.kind,
				label: ev.label,
			});
		}
	}

	const rawEntries: ActionEntry[] = [];
	for (let i = 0; i < clusters.length; i++) {
		const cluster = clusters[i];
		if (!cluster) continue;
		const next = clusters[i + 1];
		const settleOffset =
			cluster.kind === "mark"
				? 100
				: cluster.kind === "cmd" || cluster.kind === "step"
					? 250
					: cluster.kind === "nav"
						? 400
						: 500;
		let targetMs = cluster.endMs + settleOffset;
		if (next && next.startMs > cluster.endMs + 150) {
			targetMs = Math.min(targetMs, next.startMs - 100);
		}
		targetMs = Math.max(100, Math.min(targetMs, maxMs));
		const atMs = Math.max(0, Math.min(cluster.startMs, targetMs));
		rawEntries.push({
			at: Math.round(atMs / 10) / 100,
			t: Math.round(targetMs / 10) / 100,
			kind: cluster.kind,
			label:
				(cluster.label ?? "").replace(/\s+/g, " ").trim().slice(0, 64) ||
				defaultActionLabel(cluster.kind),
		});
	}

	rawEntries.sort((a, b) => a.t - b.t);
	const deduped: ActionEntry[] = [];
	for (const entry of rawEntries) {
		const last = deduped[deduped.length - 1];
		if (last !== undefined && entry.t - last.t < 0.8) {
			const merged = chooseMergedLabel(last, entry);
			deduped[deduped.length - 1] = {
				at: Math.min(last.at, entry.at),
				t: entry.t,
				kind: merged.kind,
				label: merged.label,
			};
		} else {
			deduped.push(entry);
		}
	}
	return deduped;
}

/**
 * Convert raw recording-relative action events (ms) into settled post-action
 * timestamps (seconds, 2 decimals) suitable for MP4 container metadata.
 */
export function computeActionTimestamps(
	events: ActionEvent[],
	durationSeconds: number,
): number[] {
	return computeActionEntries(events, durationSeconds).map((entry) => entry.t);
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
	title?: string;
	actions?: ActionEntry[];
	actionTimestamps?: number[];
}) {
	const { source, out, ffmpeg, signal, title, actions, actionTimestamps } =
		options;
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
			const resolvedTimestamps = actions?.length
				? actions.map((a) => a.t)
				: (actionTimestamps ?? []);
			const cleanTitle = title?.trim() || undefined;
			const hasCustomTag =
				resolvedTimestamps.length > 0 || cleanTitle !== undefined;
			const payload = hasCustomTag
				? {
						v: 2,
						...(cleanTitle ? { title: cleanTitle } : {}),
						t: resolvedTimestamps,
						...(actions?.length
							? {
									actions: actions.map((a) => ({
										at: a.at,
										t: a.t,
										k: a.kind,
										l: a.label,
									})),
								}
							: {}),
					}
				: undefined;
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
					hasCustomTag ? "+faststart+use_metadata_tags" : "+faststart",
					...(cleanTitle ? ["-metadata", `title=${cleanTitle}`] : []),
					...(payload
						? ["-metadata", `boathook_actions=${JSON.stringify(payload)}`]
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
