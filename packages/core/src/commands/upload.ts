import { stat } from "node:fs/promises";
import { t } from "@boathook/i18n";
import { pluginError } from "@boathook/plugin-sdk";
import { attachedTarget } from "../browser/refs.ts";
import type { DocumentRoot } from "../browser/tabs.ts";
import type { Response } from "../ipc/protocol.ts";
import { browserTimeout } from "../runtime/timeout.ts";

export async function handleUpload(
	page: DocumentRoot,
	{ target, files: paths }: { target: string; files: string[] },
	deadline?: number,
): Promise<Response> {
	try {
		const locator = await attachedTarget(page, target);
		let directory = false;
		for (const path of paths) {
			const entry = await stat(path).catch(() => undefined);
			if (!entry)
				return {
					ok: false,
					error: t("commands.upload.fileDoesNotExistOrInaccessible", { path }),
				};
			if (entry.isDirectory()) directory = true;
			else if (!entry.isFile())
				return {
					ok: false,
					error: t("commands.upload.notRegularFileOrDirectory", { path }),
				};
		}
		await locator.setInputFiles(paths, {
			timeout: browserTimeout(deadline),
		});
		if (directory)
			return {
				ok: true,
				data: t("commands.upload.uploadedDirectory", { target }),
			};
		const count = paths.length;
		return {
			ok: true,
			data:
				count === 1
					? t("commands.upload.file", { target })
					: t("commands.upload.files", { count, target }),
		};
	} catch (error) {
		return pluginError(error);
	}
}
