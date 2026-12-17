import { t } from "@boathook/i18n";
import { compileSafePattern } from "@boathook/plugin-sdk/utilities";
import {
	singleElement,
	targetLocator,
	validateMatches,
} from "../browser/refs.ts";
import type { DocumentRoot } from "../browser/tabs.ts";

import type { Response } from "../ipc/protocol.ts";
import { jsonResponse } from "../ipc/result.ts";
import { browserTimeout } from "../runtime/timeout.ts";
import { readFields } from "./dom-read.ts";

export function formatTable(
	headers: string[],
	rows: string[][],
	csv: boolean,
): string {
	if (csv) {
		const escapeCsvCell = (cell: string): string => {
			if (/[,"\r\n]/.test(cell)) {
				return `"${cell.replace(/"/g, '""')}"`;
			}
			return cell;
		};
		const lines = [headers.map(escapeCsvCell).join(",")];
		for (const row of rows) {
			lines.push(row.map(escapeCsvCell).join(","));
		}
		return lines.join("\n");
	}

	// Plain text table
	const widths = headers.map((header, index) =>
		rows.reduce(
			(width, row) => Math.max(width, row[index]?.length ?? 0),
			header.length,
		),
	);

	const lines: string[] = [];
	lines.push(headers.map((h, i) => h.padEnd(widths[i] ?? h.length)).join("  "));
	lines.push(widths.map((w) => "-".repeat(w)).join("  "));
	for (const row of rows) {
		lines.push(
			row.map((cell, i) => cell.padEnd(widths[i] ?? cell.length)).join("  "),
		);
	}

	return lines.join("\n");
}

export function formatLinks(
	links: { href: string; text: string }[],
	filter?: string,
): string {
	if (links.length === 0) {
		return filter
			? t("commands.extract.noLinksMatching", { filter })
			: t("commands.extract.noLinksFound");
	}

	const lines = [
		`${links.length} link${links.length === 1 ? "" : "s"} found:`,
		"",
	];
	for (const l of links) {
		const label = l.text.trim() || t("commands.extract.noText");
		lines.push(`  ${label}`);
		lines.push(`    ${l.href}`);
	}

	return lines.join("\n");
}

export async function extractTable(
	page: DocumentRoot,
	selector: string,
	options: { csv?: boolean; json?: boolean; deadline?: number } = {},
): Promise<Response> {
	const locator = await singleElement(page, selector);
	const tableData = await locator.evaluate(
		(table) => {
			if (!(table instanceof HTMLTableElement)) return null;
			const cellText = (cell: HTMLTableCellElement) => cell.innerText.trim();
			const headerRows = Array.from(table.tHead?.rows ?? []);
			const bodyRows = table.tBodies.length
				? Array.from(table.tBodies).flatMap((body) => Array.from(body.rows))
				: Array.from(table.rows).filter((row) => !headerRows.includes(row));
			const firstCells = Array.from(bodyRows[0]?.cells ?? []);
			const firstIsHeader =
				!headerRows.length &&
				firstCells.length > 0 &&
				firstCells.every((cell) => cell.tagName === "TH");
			const headers = headerRows.length
				? headerRows.flatMap((row) => Array.from(row.cells, cellText))
				: firstIsHeader
					? firstCells.map(cellText)
					: [];
			if (firstIsHeader) bodyRows.shift();
			const rows = bodyRows
				.map((row) => Array.from(row.cells, cellText))
				.filter((row) => row.length);
			if (!headers.length) {
				const width = rows.reduce(
					(maximum, row) => Math.max(maximum, row.length),
					0,
				);
				for (let index = 0; index < width; index++)
					headers.push(`col${index + 1}`);
			}
			return { headers, rows };
		},
		undefined,
		{ timeout: browserTimeout(options.deadline) },
	);

	if (!tableData)
		return {
			ok: false,
			error: t("commands.extract.expectedAnHtmlTableMatching", { selector }),
		};
	const { headers, rows } = tableData;
	if (options.json) {
		if (new Set(headers).size !== headers.length)
			return {
				ok: false,
				error: t("commands.extract.tableHasRepeatedColumnNamesChoose"),
			};
		if (rows.some((row) => row.length > headers.length))
			return {
				ok: false,
				error: t("commands.extract.tableHasRowsWiderThanIts"),
			};
		return jsonResponse(
			rows.map((row) =>
				Object.fromEntries(
					headers.map((header, index) => [header, row[index] ?? ""]),
				),
			),
		);
	}
	return { ok: true, data: formatTable(headers, rows, options.csv ?? false) };
}

export function prepareLinkFilter(source: string | undefined) {
	return source === undefined
		? undefined
		: { source, regex: compileSafePattern(source) };
}

export async function extractLinks(
	page: DocumentRoot,
	filter?: ReturnType<typeof prepareLinkFilter>,
	jsonOutput = false,
): Promise<Response> {
	const links = await page.evaluate(() => {
		const anchors = document.querySelectorAll<HTMLAnchorElement>("a[href]");
		return Array.from(anchors).map((anchor) => ({
			href: anchor.href,
			text: anchor.innerText?.trim() ?? anchor.textContent?.trim() ?? "",
		}));
	});
	const matches = filter
		? links.filter(({ href }) => filter.regex.test(href))
		: links;
	return jsonOutput
		? jsonResponse(matches)
		: { ok: true, data: formatLinks(matches, filter?.source) };
}

export async function extractMeta(
	page: DocumentRoot,
	jsonOutput = false,
): Promise<Response> {
	const meta = await page.evaluate(() => {
		const result: Record<string, unknown> = {};

		// Standard meta tags
		const standard: Record<string, string> = {};
		const metaTags = document.querySelectorAll("meta[name], meta[property]");
		for (const tag of metaTags) {
			const name =
				tag.getAttribute("name") || tag.getAttribute("property") || "";
			const content = tag.getAttribute("content") || "";
			if (name) standard[name] = content;
		}
		result.meta = standard;

		// Open Graph
		const og: Record<string, string> = {};
		for (const [key, value] of Object.entries(standard)) {
			if (key.startsWith("og:")) {
				og[key.slice(3)] = value;
			}
		}
		if (Object.keys(og).length > 0) result.openGraph = og;

		// Twitter Card
		const twitter: Record<string, string> = {};
		for (const [key, value] of Object.entries(standard)) {
			if (key.startsWith("twitter:")) {
				twitter[key.slice(8)] = value;
			}
		}
		if (Object.keys(twitter).length > 0) result.twitterCard = twitter;

		// JSON-LD
		const ldScripts = document.querySelectorAll(
			'script[type="application/ld+json"]',
		);
		const jsonLd: unknown[] = [];
		for (const script of ldScripts) {
			try {
				jsonLd.push(JSON.parse(script.textContent || ""));
			} catch {
				// skip invalid JSON-LD
			}
		}
		if (jsonLd.length > 0) result.jsonLd = jsonLd;

		// Title and canonical
		result.title = document.title;
		const canonical = document.querySelector('link[rel="canonical"]');
		if (canonical) {
			result.canonical = canonical.getAttribute("href");
		}

		return result;
	});

	if (jsonOutput) {
		return jsonResponse(meta);
	}

	// Human-readable format
	const lines: string[] = [];
	lines.push(
		t("commands.extract.pageMeta", {
			value: (meta.title as string) || t("commands.extract.noTitle"),
		}),
	);
	lines.push("");

	if (meta.canonical) {
		lines.push(t("commands.extract.canonical", { canonical: meta.canonical }));
		lines.push("");
	}

	const metaTags = meta.meta as Record<string, string>;
	if (Object.keys(metaTags).length > 0) {
		lines.push(t("commands.extract.metaTags"));
		for (const [key, value] of Object.entries(metaTags)) {
			lines.push(`  ${key}: ${value}`);
		}
		lines.push("");
	}

	if (meta.openGraph) {
		lines.push(t("commands.extract.openGraph"));
		for (const [key, value] of Object.entries(
			meta.openGraph as Record<string, string>,
		)) {
			lines.push(`  ${key}: ${value}`);
		}
		lines.push("");
	}

	if (meta.twitterCard) {
		lines.push(t("commands.extract.twitterCard"));
		for (const [key, value] of Object.entries(
			meta.twitterCard as Record<string, string>,
		)) {
			lines.push(`  ${key}: ${value}`);
		}
		lines.push("");
	}

	if (meta.jsonLd) {
		lines.push(
			t("commands.extract.jsonLdBlock", {
				length: (meta.jsonLd as unknown[]).length,
				suffix: (meta.jsonLd as unknown[]).length === 1 ? "" : "s",
			}),
		);
	}

	return { ok: true, data: lines.join("\n").trimEnd() };
}

export async function extractSelect(
	page: DocumentRoot,
	selector: string,
	attrName?: string,
	jsonOutput = false,
): Promise<Response> {
	const locator = targetLocator(page, selector);
	const elements = attrName
		? (await readFields(locator, { kind: "attribute", name: attrName })).map(
				(item) => (item?.redacted ? "[redacted]" : (item?.value ?? "")),
			)
		: await locator.evaluateAll((els) =>
				els.map(
					(el) =>
						(el as HTMLElement).innerText?.trim() ??
						el.textContent?.trim() ??
						"",
				),
			);

	validateMatches(page, selector, elements.length);

	if (jsonOutput) {
		return jsonResponse(elements);
	}

	if (elements.length === 0) {
		return {
			ok: true,
			data: t("commands.extract.noElementsFoundMatching", { selector }),
		};
	}

	const lines = [
		`${elements.length} element${elements.length === 1 ? "" : "s"} found:`,
		"",
	];
	for (const el of elements) {
		lines.push(`  ${el}`);
	}

	return { ok: true, data: lines.join("\n") };
}
