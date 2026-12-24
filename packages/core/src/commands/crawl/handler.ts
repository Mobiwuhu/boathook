import { writeFileSync } from "node:fs";
import { t } from "@boathook/i18n";
import { callerPath } from "@boathook/plugin-sdk";
import { z } from "incur";
import type { Page } from "playwright";
import type { Response } from "../../ipc/protocol.ts";
import { jsonResponse } from "../../ipc/result.ts";
import { CrawlEngine, type CrawlOptions, type CrawlResult } from "./engine.ts";

export const crawlArgs = z.object({
	url: z
		.string()
		.trim()
		.min(1)
		.transform((value) => (value.includes("://") ? value : `https://${value}`))
		.pipe(z.url({ protocol: /^https?$/ })),
});
const count = z
	.string()
	.regex(/^\d+$/)
	.transform(Number)
	.pipe(z.number().int().nonnegative());
export const crawlOptions = z
	.object({
		depth: count.optional(),
		maxPages: count.refine((n) => n > 0).optional(),
		extract: z.enum(["table", "links", "meta", "text"]).optional(),
		paginate: z.string().trim().min(1).optional(),
		rateLimit: z
			.string()
			.regex(/^\d+(?:\.\d+)?(?:\/s)?$/i)
			.transform((value) => Number(value.split("/")[0]))
			.pipe(z.number().positive())
			.optional(),
		out: callerPath().optional(),
		include: z.array(z.string().min(1)).optional(),
		exclude: z.array(z.string().min(1)).optional(),
		sameOrigin: z.boolean().optional(),
		allowExternal: z.boolean().optional(),
		allowPrivateNetwork: z.boolean().optional(),
		dryRun: z.boolean().optional(),
	})
	.refine((options) => !(options.sameOrigin && options.allowExternal), {
		error: () => t("commands.handler.chooseSameOriginOrAllowExternal"),
	})
	.refine((options) => !options.allowPrivateNetwork || options.allowExternal, {
		error: () => t("commands.handler.allowPrivateNetworkNeedsAllowExternal"),
	});
function formatResults(results: CrawlResult[]): string {
	if (results.length === 0) {
		return t("commands.handler.noPagesCrawled");
	}

	const lines: string[] = [];
	lines.push(
		t("commands.handler.crawledPage", {
			length: results.length,
			suffix: results.length === 1 ? "" : "s",
		}),
	);
	lines.push("");

	for (const result of results) {
		lines.push(`[depth=${result.depth}] ${result.url}`);
		if (typeof result.data === "string") {
			// Truncate long text output
			const text = result.data;
			if (text.length > 200) {
				lines.push(`  ${text.slice(0, 200)}...`);
			} else {
				lines.push(`  ${text}`);
			}
		} else if (
			result.data &&
			typeof result.data === "object" &&
			"error" in (result.data as Record<string, unknown>)
		) {
			lines.push(
				t("commands.crawl.handler.error", {
					error: (result.data as Record<string, unknown>).error,
				}),
			);
		} else {
			lines.push(`  ${JSON.stringify(result.data)}`);
		}
		lines.push("");
	}

	return lines.join("\n").trimEnd();
}

export async function handleCrawl(
	page: Page,
	url: string,
	options: z.output<typeof crawlOptions>,
	jsonOutput = false,
	signal?: AbortSignal,
): Promise<Response> {
	const {
		out: output,
		depth = 1,
		extract = "text",
		maxPages = 100,
		allowExternal = false,
		allowPrivateNetwork = false,
		dryRun = false,
		...rest
	} = options;
	const crawlOptions: CrawlOptions = {
		...rest,
		signal,
		output,
		depth,
		extract,
		maxPages,
		sameOrigin: !allowExternal,
		allowPrivateNetwork,
		dryRun,
		timeout: 30_000,
	};
	const engine = new CrawlEngine(crawlOptions);

	try {
		const results = await engine.crawl(page, url);
		signal?.throwIfAborted();

		// Write to file if --out specified
		if (output) {
			try {
				writeFileSync(output, JSON.stringify(results, null, 2));
			} catch (err) {
				return {
					ok: false,
					error: t("commands.handler.failedWriteOutput", {
						output,
						suffix: err instanceof Error ? err.message : String(err),
					}),
				};
			}
		}

		const failed = results.filter(
			({ data }) => data && typeof data === "object" && "error" in data,
		);
		if (failed.length)
			return {
				ok: false,
				error: t("commands.handler.pageSFailedLoad", { length: failed.length }),
				report: jsonOutput
					? jsonResponse(results)
					: { ok: true, data: formatResults(results) },
			};
		return jsonOutput
			? jsonResponse(results)
			: { ok: true, data: formatResults(results) };
	} catch (err) {
		return {
			ok: false,
			error: t("commands.handler.crawlFailed", {
				suffix: err instanceof Error ? err.message : String(err),
			}),
		};
	}
}
