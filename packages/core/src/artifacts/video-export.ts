import { dirname, join, resolve } from "node:path";
import { t } from "@boathook/i18n";
import { BlobSource, Input, MP4, WEBM } from "mediabunny";
import { writeArtifactFile } from "./store.ts";
import type { CursorEvent } from "./video-cursor.ts";

type Size = { width: number; height: number };

export function videoContentType(path: string) {
	return path.toLowerCase().endsWith(".mp4") ? "video/mp4" : "video/webm";
}

export function resolveFfmpeg() {
	const name = process.env.BOATHOOK_FFMPEG?.trim() ?? "ffmpeg";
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

// ASS timestamps are in centiseconds. One vector per pointer change lets FFmpeg
// render at the source frame rate without a second full-frame pixel stream.
function time(ms: number) {
	const cs = Math.max(0, Math.round(ms / 10));
	const digits = (n: number) => String(Math.floor(n)).padStart(2, "0");
	return `${Math.floor(cs / 360000)}:${digits((cs / 6000) % 60)}:${digits((cs / 100) % 60)}.${digits(cs % 100)}`;
}

function cursorScript(
	events: readonly CursorEvent[],
	size: Size,
	durationMs: number,
) {
	const header = /* i18n-technical: ASS vector script header */ `[Script Info]
ScriptType: v4.00+
ScaledBorderAndShadow: yes
PlayResX: ${size.width}
PlayResY: ${size.height}
[V4+ Styles]
Format: Name,Fontname,Fontsize,PrimaryColour,SecondaryColour,OutlineColour,BackColour,Bold,Italic,Underline,StrikeOut,ScaleX,ScaleY,Spacing,Angle,BorderStyle,Outline,Shadow,Alignment,MarginL,MarginR,MarginV,Encoding
Style: Default,Arial,16,&H00303BFF,&H00303BFF,&H00FFFFFF,&H00000000,0,0,0,0,100,100,0,0,1,2,0,5,0,0,0,1
[Events]
Format: Layer,Start,End,Style,Name,MarginL,MarginR,MarginV,Effect,Text`;
	const lines = [header];
	const circle =
		"m 0 8 b 0 4 4 0 8 0 12 0 16 4 16 8 16 12 12 16 8 16 4 16 0 12 0 8";
	for (const [i, event] of events.entries()) {
		const { viewport, t: start } = event;
		// CDP fits the visual viewport in CSS pixels, never upscales for DPR,
		// and pads unused space at the bottom or right.
		const scale = Math.min(
			viewport.scale,
			size.width / viewport.width,
			size.height / viewport.height,
		);
		const x = Math.round(event.x * scale);
		const y = Math.round(event.y * scale);
		const draw = (layer: number, end: number, style: string) => {
			if (time(end) === time(start)) return;
			lines.push(
				String.raw`Dialogue: ${layer},${time(start)},${time(end)},Default,,0,0,0,,{\pos(${x},${y})\p1${style}}${circle}`,
			);
		};
		const next = events[i + 1];
		draw(2, next?.t ?? durationMs + 1000, "");
		if (event.type === "down")
			draw(
				1,
				start + 550,
				"\\1a&HBF&\\3c&H303BFF&\\fscx125\\fscy125\\t(0,550,\\fscx450\\fscy450)\\fad(0,550)",
			);
		if (next && event.type === "move")
			draw(0, start + 150, "\\bord0\\fscx55\\fscy55\\alpha&H80&\\fad(0,150)");
	}
	return `${lines.join("\n")}\n`;
}

export async function exportVideo(options: {
	source: string;
	out: string;
	events?: readonly CursorEvent[];
	elapsedMs: number;
	ffmpeg?: string;
	signal?: AbortSignal;
}) {
	const { source, out, events, elapsedMs, ffmpeg, signal } = options;
	const raw = Bun.file(source);
	if (!raw.size)
		throw new Error(t("commands.video.recordingDidNotProduceVideoFile"));
	const size = await videoDimensions(raw);
	const mp4 = videoContentType(out) === "video/mp4";
	return writeArtifactFile(
		out,
		async (pending) => {
			if (!mp4 && !events?.length)
				return { size, sizeBytes: await Bun.write(pending, raw) };
			if (!ffmpeg)
				throw new Error(t("commands.video.ffmpegRequiredForPostProcess"));
			const filters: string[] = [];
			const cwd = dirname(source);
			if (events?.length) {
				if (!size)
					throw new Error(t("commands.video.recordingDidNotProduceVideoFile"));
				await Bun.write(
					join(cwd, "cursor.ass"),
					cursorScript(events, size, elapsedMs),
				);
				filters.push("ass=cursor.ass");
			}
			if (mp4) filters.push("pad=ceil(iw/2)*2:ceil(ih/2)*2");
			const output = mp4
				? [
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
						"-f",
						"mp4",
					]
				: [
						"-c:v",
						"libvpx-vp9",
						"-crf",
						"30",
						"-b:v",
						"0",
						"-deadline",
						"realtime",
						"-cpu-used",
						"6",
						"-f",
						"webm",
					];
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
					filters.join(","),
					...output,
					resolve(pending),
				],
				{
					cwd,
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
			const encoded =
				file.size && (await videoDimensions(file, mp4 ? "avc" : "vp9"));
			if (!encoded)
				throw new Error(t("commands.video.recordingDidNotProduceVideoFile"));
			return { size: encoded, sizeBytes: file.size };
		},
		signal,
	);
}
