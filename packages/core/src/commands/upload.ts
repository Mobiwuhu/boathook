import { stat } from "node:fs/promises";
import { t } from "@boathook/i18n";
import { pluginError } from "@boathook/plugin-sdk";
import { driverOptions } from "../browser/driver.ts";
import { attachedTarget } from "../browser/refs.ts";
import type { DocumentRoot } from "../browser/tabs.ts";
import { jsonResponse, type Response } from "../ipc/result.ts";

export async function handleUpload(
	page: DocumentRoot,
	{ target, files: paths }: { target: string; files: string[] },
	request: { readonly json?: boolean } = {},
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
		await locator.setInputFiles(paths, driverOptions());
		if (request.json)
			return jsonResponse({
				target,
				directory,
				...(directory ? {} : { count: paths.length }),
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
