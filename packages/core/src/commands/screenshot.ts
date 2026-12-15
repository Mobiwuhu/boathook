import { extname, resolve } from "node:path";
import type { CommandAttachment } from "@boathook/plugin-sdk";
import type { Locator } from "playwright";
import type { Annotation } from "../artifacts/annotation.ts";
import {
	applyArtifactRetention,
	artifactDirectory,
	defaultArtifactPath,
	SCREENSHOT_ARTIFACT_KIND,
} from "../artifacts/store.ts";
import type { PageEnvironment } from "../browser/environment.ts";
import { resolveLocator } from "../browser/refs.ts";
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
	if (!selector) return;
	const match = resolveLocator(target(), selector);
	if ("error" in match) throw new Error(match.error);
	const count = await match.locator.count();
	if (count === 0)
		throw new Error(`No element matching screenshot selector: ${selector}`);
	if (count > 1)
		throw new Error(
			"Screenshot selector matched " +
				count +
				" elements. Use a unique selector or snapshot ref.",
		);
	return match.locator;
}

function outputFor(input: ScreenshotOptions, directory: string) {
	const extension = input.out && extname(input.out).toLowerCase();
	if (extension && ![".png", ".jpg", ".jpeg"].includes(extension))
		throw new Error("Screenshot paths must end in .png, .jpg or .jpeg.");
	return input.out
		? extension
			? input.out
			: `${input.out}.png`
		: defaultArtifactPath(directory, "screenshot", "png");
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
		const path = outputFor(input, directory);
		const locator = await screenshotLocator(target, input.selector);
		async function take(
			annotations?: Annotation[],
			snapshot?: { snapshotId: string; revision: number },
			verify?: () => Promise<void>,
		) {
			const receipt = await capture({
				path,
				viewport: !input.full,
				locator,
				annotations,
				verify,
			});
			const lines = [path];
			if (receipt.truncated)
				lines.unshift(
					"Page too tall for full-page screenshot. Captured viewport only.",
				);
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
				name: "Screenshot",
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
		return {
			ok: false,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}
