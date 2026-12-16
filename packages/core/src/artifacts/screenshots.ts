import { readFileSync } from "node:fs";
import {
	artifactDirectory,
	listArtifactFiles,
	SCREENSHOT_ARTIFACT_KIND,
} from "./store.ts";

export const noScreenshots = {
	ok: false,
	error:
		"No screenshots found. Capture a screenshot with screenshot take first.",
} as const;

// The inventory and both HTML views share the same files and modification times.
export function screenshotImages(dir = artifactDirectory("screenshots")) {
	return listArtifactFiles(dir, SCREENSHOT_ARTIFACT_KIND).map(
		({ name, path, mtimeMs }) => ({
			name,
			mtime: new Date(mtimeMs),
			base64: `data:${Bun.file(path).type};base64,${readFileSync(path).toString("base64")}`,
		}),
	);
}
export type ScreenshotImage = ReturnType<typeof screenshotImages>[number];
