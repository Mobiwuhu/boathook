import { stat } from "node:fs/promises";
import { resolveLocator } from "../browser/refs.ts";
import type { DocumentRoot } from "../browser/tabs.ts";
import type { Response } from "../ipc/protocol.ts";
import { browserTimeout } from "../runtime/timeout.ts";

export async function handleUpload(
	page: DocumentRoot,
	{ target, files: paths }: { target: string; files: string[] },
	deadline?: number,
): Promise<Response> {
	try {
		const result = resolveLocator(page, target);
		if ("error" in result) return { ok: false, error: result.error };
		let directory = false;
		for (const path of paths) {
			const entry = await stat(path).catch(() => undefined);
			if (!entry)
				return {
					ok: false,
					error: `File does not exist or is inaccessible: ${path}`,
				};
			if (entry.isDirectory()) directory = true;
			else if (!entry.isFile())
				return { ok: false, error: `Not a regular file or directory: ${path}` };
		}
		await result.locator.setInputFiles(paths, {
			timeout: browserTimeout(deadline),
		});
		if (directory)
			return { ok: true, data: `Uploaded directory to ${target}.` };
		const count = paths.length;
		return {
			ok: true,
			data: `Uploaded ${count} ${count === 1 ? "file" : "files"} to ${target}.`,
		};
	} catch (error) {
		return {
			ok: false,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}
