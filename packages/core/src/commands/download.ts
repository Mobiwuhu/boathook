import { copyFile, mkdir, mkdtemp, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { t } from "@boathook/i18n";
import { z } from "incur";
import type { Request } from "playwright";
import { driverOptions } from "../browser/driver.ts";
import { singleElement } from "./../browser/refs.ts";
import { jsonResponse, type Response } from "../ipc/result.ts";
import {
	browserTimeout,
	driverCall,
	resolveTimeout,
} from "../runtime/timeout.ts";
import type { PageInvocation } from "./definitions/definition.ts";

const bytes = z
	.string()
	.regex(/^\d+$/)
	.refine((n) => Number.isSafeInteger(Number(n)), {
		error: () => t("commands.download.expectedSafeByteCount"),
	})
	.optional();
export const downloadOptions = z.object({
	expectType: z
		.string()
		.trim()
		.min(1)
		.optional()
		.describe(t("commands.download.expectedMimeTypeInferredFromSuggested")),
	expectMinSize: bytes.describe(t("commands.download.minimumSizeInBytes")),
	expectMaxSize: bytes.describe(t("commands.download.maximumSizeInBytes")),
});
type Checks = z.infer<typeof downloadOptions>;

type DownloadContext = Pick<
	PageInvocation,
	"target" | "page" | "request" | "config" | "executionDeadline" | "signal"
> & { activeTabState: Pick<PageInvocation["activeTabState"], "downloads"> };

// A failed expectation or cancelled transfer cannot truncate the destination.
async function publish(
	source: string,
	destination: string,
	signal: AbortSignal,
) {
	const directory = dirname(destination);
	await mkdir(directory, { recursive: true });
	const staging = await mkdtemp(join(directory, ".boathook-download-"));
	try {
		const copy = join(staging, "file");
		await copyFile(source, copy);
		signal.throwIfAborted();
		await rename(copy, destination);
	} finally {
		await rm(staging, { recursive: true, force: true });
	}
}

async function claim(
	ctx: DownloadContext,
	signal: AbortSignal,
	selector?: string,
) {
	const { downloads } = ctx.activeTabState;
	if (!selector) return downloads.take(signal);
	const locator = await singleElement(ctx.target(), selector);
	// Link downloads can be disambiguated even when the page starts other files.
	const href = await locator.evaluate(
		(el) => el.closest<HTMLAnchorElement>("a[href]")?.href,
		undefined,
		driverOptions(),
	);
	const urls = new Set<string>();
	if (href && !href.startsWith("javascript:"))
		urls.add(href.split("#")[0] ?? href);
	const redirect = (request: Request) => {
		const from = request.redirectedFrom();
		if (from && urls.has(from.url())) urls.add(request.url());
	};
	if (urls.size) ctx.page.on("request", redirect);
	try {
		signal.throwIfAborted();
		const before = downloads.cursor;
		await locator.click(driverOptions());
		return await downloads.take(
			signal,
			downloads.afterClick(before),
			(url) => !urls.size || urls.has(url),
		);
	} finally {
		if (urls.size) ctx.page.off("request", redirect);
	}
}

export async function handleDownload(
	ctx: DownloadContext,
	checks: Checks,
	path: string,
	selector?: string,
): Promise<Response> {
	const { expectType, expectMinSize, expectMaxSize } = checks;
	const minimum = Number(expectMinSize ?? 0),
		maximum = Number(expectMaxSize ?? Infinity);
	if (minimum > maximum || (path && !path.trim()))
		return {
			ok: false,
			code: "INVALID_ARGUMENTS",
			exitCode: 2,
			error: t("commands.download.provideValidPathAndOrderedSize"),
		};
	const deadline =
		ctx.executionDeadline ??
		performance.now() +
			resolveTimeout(ctx.request.timeout, ctx.config?.timeout);
	const timeout = AbortSignal.timeout(browserTimeout(deadline));
	const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
	let cancel: (() => void) | undefined;
	try {
		const file = await claim(ctx, signal, selector);
		cancel = () => {
			void file.cancel().catch(() => {});
		};
		if (signal.aborted) cancel();
		else signal.addEventListener("abort", cancel, { once: true });
		// The receipt is a raw Download. Cancelling a stalled transfer may
		// itself go unanswered, so stop waiting for Chrome independently.
		const failure = await driverCall(signal, () => file.failure());
		if (failure) throw new Error(failure);
		const source = await driverCall(signal, () => file.path());
		const { size } = await stat(source);
		const filename = file.suggestedFilename();
		const mimeType = Bun.file(filename).type.split(";")[0];
		if (expectType && mimeType !== expectType)
			throw new Error(
				t("commands.download.expectedTypeButGot", { expectType, mimeType }),
			);
		if (size < minimum || size > maximum)
			throw new Error(
				t("commands.download.downloadSizeBytesOutsideRequestedRange", {
					size,
					minimum,
					maximum,
				}),
			);
		signal.throwIfAborted();
		if (path) await publish(source, path, signal);
		const result = {
			filename,
			path: path || source,
			url: file.url(),
			size,
			mimeType,
		};
		return ctx.request.json
			? jsonResponse(result)
			: {
					ok: true,
					data: t("commands.download.saved", {
						filename,
						path: result.path,
						size,
						mimeType,
					}),
				};
	} catch (error) {
		if (signal.aborted)
			return {
				ok: false,
				code: ctx.signal?.aborted ? "WAIT_CANCELLED" : "WAIT_TIMEOUT",
				exitCode: 3,
				error: ctx.signal?.aborted
					? t("commands.download.downloadCancelled")
					: t("commands.download.timedOutWaitingDownload"),
			};
		throw error;
	} finally {
		if (cancel) signal.removeEventListener("abort", cancel);
	}
}
