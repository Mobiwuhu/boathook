import {
	existsSync,
	readdirSync,
	renameSync,
	statSync,
	unlinkSync,
} from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import type { Response } from "../ipc/protocol.ts";
import { jsonResponse } from "../ipc/result.ts";
import { durationMs } from "../runtime/duration.ts";
import { stateRoot } from "../storage/paths.ts";

export function artifactDirectory(kind: string): string {
	return join(
		process.env.BOATHOOK_ARTIFACT_DIR ?? join(stateRoot(), "artifacts"),
		kind,
	);
}

export function defaultArtifactPath(
	directory: string,
	prefix: string,
	extension: string,
): string {
	const timestamp = new Date().toISOString().replaceAll(":", "-");
	return join(
		directory,
		`${prefix}-${timestamp}-${crypto.randomUUID()}.${extension}`,
	);
}

export async function writeArtifact(
	path: string,
	bytes: Uint8Array,
	signal?: AbortSignal,
	beforeCommit?: () => Promise<void>,
) {
	const directory = dirname(path);
	const pending = join(directory, `.${basename(path)}.${crypto.randomUUID()}`);
	await mkdir(directory, { recursive: true });
	try {
		signal?.throwIfAborted();
		await Bun.write(pending, bytes);
		await beforeCommit?.();
		signal?.throwIfAborted();
		renameSync(pending, path);
	} catch (error) {
		await rm(pending, { force: true }).catch(() => {});
		throw error;
	}
}

type ArtifactKind = {
	singular: string;
	plural: string;
	extensions: Set<string>;
};

type ArtifactEntry = {
	name: string;
	path: string;
	sizeBytes: number;
	mtimeMs: number;
};

export const SCREENSHOT_ARTIFACT_KIND: ArtifactKind = {
	singular: "screenshot",
	plural: "screenshots",
	extensions: new Set([".png", ".jpg", ".jpeg", ".webp"]),
};

export const TRACE_ARTIFACT_KIND: ArtifactKind = {
	singular: "trace",
	plural: "traces",
	extensions: new Set([".zip"]),
};

export const VIDEO_ARTIFACT_KIND: ArtifactKind = {
	singular: "video",
	plural: "videos",
	extensions: new Set([".webm"]),
};

function isArtifactFile(filepath: string, kind: ArtifactKind): boolean {
	try {
		return (
			kind.extensions.has(extname(filepath).toLowerCase()) &&
			statSync(filepath).isFile()
		);
	} catch {
		return false;
	}
}

export function formatArtifactBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function listArtifactFiles(
	dir: string,
	kind: ArtifactKind,
): ArtifactEntry[] {
	if (!existsSync(dir)) return [];

	return readdirSync(dir)
		.filter((name) => isArtifactFile(join(dir, name), kind))
		.map((name) => {
			const path = join(dir, name);
			const stat = statSync(path);
			return {
				name,
				path,
				sizeBytes: stat.size,
				mtimeMs: stat.mtimeMs,
			};
		})
		.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function resolveCutoff(duration: string | undefined): number | null | Response {
	if (!duration) return null;

	const parsed = durationMs.safeParse(duration);
	if (!parsed.success) {
		return {
			ok: false,
			code: "INVALID_ARGUMENTS",
			exitCode: 2,
			error: `Invalid duration format: "${duration}". Use formats like "7d", "24h", "30m".`,
		};
	}

	return Date.now() - parsed.data;
}

export function cleanArtifacts(
	args: string[],
	options: {
		dir: string;
		kind: ArtifactKind;
		json?: boolean;
	},
): Response {
	let duration: string | undefined;
	let dryRun = false;
	for (let i = 0; i < args.length; i++) {
		const token = args[i];
		if (token === "--dry-run" && !dryRun) dryRun = true;
		else if (token === "--older-than" && duration === undefined) {
			duration = args[++i];
			if (!duration || duration.startsWith("-"))
				return {
					ok: false,
					code: "INVALID_ARGUMENTS",
					exitCode: 2,
					error: "Missing duration value for --older-than",
				};
		} else
			return {
				ok: false,
				code: "INVALID_ARGUMENTS",
				exitCode: 2,
				error: "Expected clean [--older-than DURATION] [--dry-run].",
			};
	}
	const cutoff = resolveCutoff(duration);
	if (cutoff && typeof cutoff !== "number") return cutoff;

	if (!options.json && !existsSync(options.dir))
		return {
			ok: true,
			data: `No ${options.kind.plural} directory found.`,
		};
	const matched = listArtifactFiles(options.dir, options.kind).filter(
		(entry) => (typeof cutoff === "number" ? entry.mtimeMs < cutoff : true),
	);

	if (!dryRun) {
		for (const entry of matched) {
			unlinkSync(entry.path);
		}
	}
	if (options.json)
		return jsonResponse({ dryRun, count: matched.length, files: matched });
	if (!dryRun) {
		return {
			ok: true,
			data: `Deleted ${matched.length} ${options.kind.singular}${matched.length === 1 ? "" : "s"}.`,
		};
	}

	const totalSize = matched.reduce((sum, entry) => sum + entry.sizeBytes, 0);
	const summary = `Would delete ${matched.length} ${options.kind.singular}${matched.length === 1 ? "" : "s"} (${formatArtifactBytes(totalSize)}).`;
	if (matched.length === 0) {
		return { ok: true, data: summary };
	}

	const listing = matched.map(
		(entry) => `  ${entry.name}  ${formatArtifactBytes(entry.sizeBytes)}`,
	);
	return { ok: true, data: `${summary}\n${listing.join("\n")}` };
}

export function applyArtifactRetention(
	dir: string,
	kind: ArtifactKind,
	retention?: string,
): number {
	if (!retention || !existsSync(dir)) {
		return 0;
	}

	const cutoff = resolveCutoff(retention);
	if (cutoff && typeof cutoff !== "number") {
		return 0;
	}

	let deleted = 0;
	for (const entry of listArtifactFiles(dir, kind)) {
		if (typeof cutoff === "number" && entry.mtimeMs < cutoff) {
			unlinkSync(entry.path);
			deleted++;
		}
	}
	return deleted;
}
