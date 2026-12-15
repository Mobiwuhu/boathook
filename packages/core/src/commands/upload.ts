import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { resolveLocator } from "../browser/refs.ts";
import type { DocumentRoot } from "../browser/tabs.ts";
import type { Response } from "../ipc/protocol.ts";

export async function handleUpload(
	page: DocumentRoot,
	args: string[],
): Promise<Response> {
	const [target, ...files] = args;
	if (!target || !files.length) {
		return {
			ok: false,
			error:
				"Usage: boathook --session NAME upload <selector|@ref> <file> [file ...]",
		};
	}
	try {
		const result = resolveLocator(page, target);
		if ("error" in result) return { ok: false, error: result.error };
		const paths = files.map((file) => resolve(file));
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
		await result.locator.setInputFiles(paths, { timeout: 10_000 });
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
