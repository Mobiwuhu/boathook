import { resolve } from "node:path";
import { t } from "@boathook/i18n";
import type { CommandAttachment } from "@boathook/plugin-sdk";
import { pluginError } from "@boathook/plugin-sdk";
import type { Locator } from "playwright";
import type { Annotation } from "../artifacts/annotation.ts";
import {
	applyArtifactRetention,
	artifactDirectory,
	defaultArtifactPath,
	SCREENSHOT_ARTIFACT_KIND,
} from "../artifacts/store.ts";
import type { PageEnvironment } from "../browser/environment.ts";
import { singleElement } from "../browser/refs.ts";
import type { DocumentRoot, TabState } from "../browser/tabs.ts";
import { jsonResponse, type Response } from "../ipc/result.ts";
import { handleSnapshot } from "./snapshot.ts";

export type ScreenshotOptions = {
	out?: string;
	full?: boolean;
	selector?: string;
	annotate?: boolean;
};

export async function screenshotLocator(
	target: () => DocumentRoot,
	selector?: string,
): Promise<Locator | undefined> {
	return selector ? singleElement(target(), selector) : undefined;
}

export async function handleScreenshot(
	{
		capture,
		target,
	}: Pick<PageEnvironment, "capture"> & { target: () => DocumentRoot },
	input: ScreenshotOptions,
	options: {
		defaultDir?: string;
		identity: TabState["identity"];
		json?: boolean;
		retention?: string;
		signal?: AbortSignal;
		deadline?: number;
	},
): Promise<Response> {
	const directory = options.defaultDir ?? artifactDirectory("screenshots");
	try {
		const path =
			input.out ?? defaultArtifactPath(directory, "screenshot", "png");
		const locator = await screenshotLocator(target, input.selector);
		async function take(
			annotations?: Annotation[],
			snapshot?: { snapshotId: string; revision: number },
			verify?: () => Promise<void>,
		) {
			const receipt = await capture({
				deadline: options.deadline,
				path,
				viewport: !input.full,
				locator,
				annotations,
				verify,
			});
			const lines = [path];
			if (receipt.truncated)
				lines.unshift(t("commands.screenshot.pageTooTallFullPageScreenshot"));
			for (const info of receipt.annotations ?? [])
				lines.push(
					"[" +
						info.number +
						"] " +
						info.ref +
						" " +
						info.role +
						" " +
						info.name,
				);
			const text = lines.join("\n");
			const response = options.json
				? jsonResponse({
						text,
						path,
						tabId: options.identity.id,
						...receipt,
						...snapshot,
					})
				: { ok: true as const, data: text };
			const attachment: CommandAttachment = {
				name: t("commands.screenshot.attachment.screenshot"),
				path: resolve(path),
				contentType: receipt.format === "jpeg" ? "image/jpeg" : "image/png",
			};
			applyArtifactRetention(
				directory,
				SCREENSHOT_ARTIFACT_KIND,
				options.retention,
			);
			return { ...response, attachments: [attachment] };
		}
		return input.annotate
			? await handleSnapshot(
					target(),
					{
						interactive: true,
						identity: options.identity,
						signal: options.signal,
						deadline: options.deadline,
					},
					take,
				)
			: await take();
	} catch (error) {
		return pluginError(error);
	}
}
