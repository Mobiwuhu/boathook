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
	ifChanged?: boolean;
	threshold?: number;
	screenshotFormat?: "png" | "jpeg";
	screenshotQuality?: number;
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
	const pathFormat = extension
		? extension === ".png"
			? "png"
			: "jpeg"
		: undefined;
	const format = pathFormat ?? input.screenshotFormat ?? "png";
	const suffix = format === "jpeg" ? "jpg" : "png";
	const path = input.out
		? extension
			? input.out
			: `${input.out}.${suffix}`
		: defaultArtifactPath(directory, "screenshot", suffix);
	const warnings = [];
	if (input.screenshotFormat && format !== input.screenshotFormat)
		warnings.push(
			"Screenshot format conflicts with the path extension. Wrote " +
				format +
				" to match the file name.",
		);
	if (format === "png" && input.screenshotQuality !== undefined)
		warnings.push("Screenshot quality applies to JPEG. PNG is lossless.");
	return { path, format, warnings };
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
		const { path, format, warnings } = outputFor(input, directory);
		const locator = await screenshotLocator(target, input.selector);
		const changeThreshold =
			input.threshold ?? (input.ifChanged ? 0 : undefined);
		async function take(
			annotations?: Annotation[],
			snapshot?: { snapshotId: string; revision: number },
			verify?: () => Promise<void>,
		) {
			const receipt = await capture({
				path,
				viewport: !input.full,
				locator,
				format,
				annotations,
				changeThreshold,
				verify,
				quality: format === "jpeg" ? input.screenshotQuality : undefined,
			});
			if (receipt.changed === false) {
				const text =
					"Screenshot skipped. Pixels changed by " +
					(receipt.pixelChangeRatio * 100).toFixed(2) +
					"%.";
				const response = options.json
					? jsonResponse({ text, tabId: options.identity.id, ...receipt })
					: { ok: true as const, data: text };
				return { response, publish: false };
			}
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
			lines.push(...warnings);
			const text = lines.join("\n");
			const response = options.json
				? jsonResponse({
						text,
						path,
						tabId: options.identity.id,
						...receipt,
						...snapshot,
						...(warnings.length && { warnings }),
					})
				: { ok: true as const, data: text };
			const attachment: CommandAttachment = {
				name: "Screenshot",
				path: resolve(path),
				contentType: format === "jpeg" ? "image/jpeg" : "image/png",
			};
			applyArtifactRetention(
				directory,
				SCREENSHOT_ARTIFACT_KIND,
				options.retention,
			);
			return {
				response: { ...response, attachments: [attachment] },
				publish: true,
			};
		}
		return input.annotate
			? await handleSnapshot(
					target(),
					{
						interactive: true,
						identity: options.identity,
						signal: options.signal,
						deadline: options.deadline,
						remember: false,
					},
					take,
				)
			: (await take()).response;
	} catch (error) {
		return {
			ok: false,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}
