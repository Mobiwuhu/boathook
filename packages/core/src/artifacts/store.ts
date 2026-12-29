import {
	existsSync,
	readdirSync,
	renameSync,
	statSync,
	unlinkSync,
} from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { t } from "@boathook/i18n";
import { z } from "zod";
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
	return writeArtifactFile(
		path,
		async (pending) => {
			await Bun.write(pending, bytes);
			await beforeCommit?.();
		},
		signal,
	);
}

// Place the pending file beside its destination even when the capture is on another volume.
export async function writeArtifactFile<T>(
	path: string,
	write: (pending: string) => Promise<T>,
	signal?: AbortSignal,
): Promise<T> {
	const directory = dirname(path);
	const pending = join(directory, `.${basename(path)}.${crypto.randomUUID()}`);
	await mkdir(directory, { recursive: true });
	try {
		signal?.throwIfAborted();
		const result = await write(pending);
		signal?.throwIfAborted();
		renameSync(pending, path);
		return result;
	} catch (error) {
		await rm(pending, { force: true }).catch(() => {});
		throw error;
	}
}

export type ArtifactKind = {
	directory: string;
	label: (count?: number) => string;
	extensions: Set<string>;
};

type ArtifactEntry = {
	name: string;
	path: string;
	sizeBytes: number;
	mtimeMs: number;
};

export const SCREENSHOT_ARTIFACT_KIND: ArtifactKind = {
	directory: "screenshots",
	label: (count) =>
		count === 1
			? t("artifacts.store.screenshot")
			: t("artifacts.store.screenshots"),
	extensions: new Set([".png", ".jpg", ".jpeg", ".webp"]),
};

export const TRACE_ARTIFACT_KIND: ArtifactKind = {
	directory: "traces",
	label: (count) =>
		count === 1 ? t("artifacts.store.trace") : t("artifacts.store.traces"),
	extensions: new Set([".zip"]),
};

export const VIDEO_ARTIFACT_KIND: ArtifactKind = {
	directory: "videos",
	label: (count) =>
		count === 1 ? t("artifacts.store.video") : t("artifacts.store.videos"),
	extensions: new Set([".webm", ".mp4"]),
};

export function formatArtifactBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// Cleanup can remove an entry after readdir. An unreadable entry must not
// prevent listing the other artifacts, and each file needs only one stat.
export function artifactFile(
	dir: string,
	name: string,
): ArtifactEntry | undefined {
	const path = join(dir, name);
	try {
		const stat = statSync(path);
		if (stat.isFile())
			return { name, path, sizeBytes: stat.size, mtimeMs: stat.mtimeMs };
	} catch {
		return undefined;
	}
}

export function listArtifactFiles(
	dir: string,
	kind: ArtifactKind,
): ArtifactEntry[] {
	if (!existsSync(dir)) return [];

	const files: ArtifactEntry[] = [];
	for (const name of readdirSync(dir)) {
		if (!kind.extensions.has(extname(name).toLowerCase())) continue;
		const file = artifactFile(dir, name);
		if (file) files.push(file);
	}
	return files.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

export const artifactCleanOptions = z.object({
	olderThan: durationMs.optional(),
	dryRun: z.boolean().optional(),
});

export function cleanArtifactFiles(options: {
	dir: string;
	kind: ArtifactKind;
	olderThan?: number;
	dryRun?: boolean;
	json?: boolean;
}): Response {
	const { olderThan, dryRun = false } = options;
	const cutoff = olderThan === undefined ? undefined : Date.now() - olderThan;
	if (!options.json && !existsSync(options.dir))
		return {
			ok: true,
			data: t("artifacts.store.noDirectoryFound", {
				plural: options.kind.label(),
			}),
		};
	const matched = listArtifactFiles(options.dir, options.kind).filter(
		(entry) => cutoff === undefined || entry.mtimeMs < cutoff,
	);

	if (!dryRun) {
		for (const entry of matched) {
			unlinkSync(entry.path);
		}
	}
	if (options.json)
		return jsonResponse({ dryRun, count: matched.length, files: matched });
	const count = matched.length;
	const kind = options.kind.label(count);
	if (!dryRun) {
		return {
			ok: true,
			data: t("artifacts.store.deleted", { count, kind }),
		};
	}

	const totalSize = matched.reduce((sum, entry) => sum + entry.sizeBytes, 0);
	const summary = t("artifacts.store.wouldDelete", {
		count,
		kind,
		value: formatArtifactBytes(totalSize),
	});
	const listing = matched.map(
		(entry) => `  ${entry.name}  ${formatArtifactBytes(entry.sizeBytes)}`,
	);
	return { ok: true, data: [summary, ...listing].join("\n") };
}

export function applyArtifactRetention(
	dir: string,
	kind: ArtifactKind,
	retention?: string,
): number {
	if (!retention || !existsSync(dir)) {
		return 0;
	}

	const duration = durationMs.safeParse(retention);
	if (!duration.success) return 0;
	const cutoff = Date.now() - duration.data;

	let deleted = 0;
	for (const entry of listArtifactFiles(dir, kind)) {
		if (entry.mtimeMs < cutoff) {
			unlinkSync(entry.path);
			deleted++;
		}
	}
	return deleted;
}
