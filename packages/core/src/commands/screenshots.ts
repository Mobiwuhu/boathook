import { existsSync } from "node:fs";
import { t } from "@boathook/i18n";
import {
	artifactDirectory,
	formatArtifactBytes,
	listArtifactFiles,
	SCREENSHOT_ARTIFACT_KIND,
} from "../artifacts/store.ts";
import type { Response } from "../ipc/protocol.ts";
import { jsonResponse } from "../ipc/result.ts";

export function listScreenshots(
	json = false,
	dir = artifactDirectory("screenshots"),
): Response {
	if (!json && !existsSync(dir)) {
		return {
			ok: true,
			data: t("commands.screenshots.noScreenshotsDirectoryFound"),
		};
	}

	const entries = listArtifactFiles(dir, SCREENSHOT_ARTIFACT_KIND);
	if (json) return jsonResponse(entries);

	if (entries.length === 0) {
		return { ok: true, data: t("commands.screenshots.noScreenshotsFound") };
	}

	const lines = entries.map((entry) => {
		const date = new Date(entry.mtimeMs).toISOString();
		return `${entry.name}  ${formatArtifactBytes(entry.sizeBytes)}  ${date}`;
	});

	return { ok: true, data: lines.join("\n") };
}

export function countScreenshots(
	json = false,
	dir = artifactDirectory("screenshots"),
): Response {
	if (!json && !existsSync(dir)) {
		return {
			ok: true,
			data: t("commands.screenshots.noScreenshotsDirectoryFound"),
		};
	}

	const files = listArtifactFiles(dir, SCREENSHOT_ARTIFACT_KIND);
	const count = files.length;
	const sizeBytes = files.reduce((total, file) => total + file.sizeBytes, 0);
	if (json) return jsonResponse({ count, sizeBytes });

	return {
		ok: true,
		data: t("commands.screenshots.total", {
			count,
			kind: SCREENSHOT_ARTIFACT_KIND.label(count),
			size: formatArtifactBytes(sizeBytes),
		}),
	};
}
