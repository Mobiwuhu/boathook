import { t } from "@boathook/i18n";
import type { Page } from "playwright";
import type { Response } from "../ipc/protocol.ts";
import { jsonResponse } from "../ipc/result.ts";
import { loadCheckPage } from "./goto.ts";
import { limitContent } from "./text.ts";

const categories = {
	meta: () => t("commands.seo.label.meta"),
	technical: () => t("commands.seo.label.technical"),
	headings: () => t("commands.seo.label.headings"),
	images: () => t("commands.seo.label.images"),
	links: () => t("commands.seo.label.links"),
	structuredData: () => t("commands.seo.structuredData"),
	social: () => t("commands.seo.label.social"),
};
const names = {
	title: () => t("commands.seo.label.title"),
	description: () => t("commands.seo.label.description"),
	canonical: () => t("commands.seo.canonicalUrl"),
	viewport: () => t("commands.seo.label.viewport"),
	language: () => t("commands.seo.label.language"),
	https: () => t("commands.seo.label.hTTPS"),
	h1: () => t("commands.seo.label.h"),
	hierarchy: () => t("commands.seo.label.hierarchy"),
	altText: () => t("commands.seo.altText"),
	dimensions: () => t("commands.seo.label.dimensions"),
	internalLinks: () => t("commands.seo.internalLinks"),
	linkTextQuality: () => t("commands.seo.linkTextQuality"),
	jsonLd: () => t("commands.seo.label.jSONLD"),
	openGraph: () => t("commands.seo.openGraph"),
};

type SeoCheck = {
	category: keyof typeof categories;
	name: keyof typeof names;
	status: "pass" | "warn" | "fail";
	value?:
		| string
		| number
		| boolean
		| string[]
		| Record<string, number | string | boolean>;
	display?: string;
	recommendation?: string;
};

type SeoReport = {
	url: string;
	checks: SeoCheck[];
	score?: number | null;
};

export function parseSeoChecks(raw?: string): Set<string> | undefined {
	if (raw === undefined) return;
	const allowed = new Set(["meta", "headings", "images", "links"]);
	return new Set(
		raw.split(",").map((value) => {
			const category = value.trim().toLowerCase();
			if (!allowed.has(category))
				throw new Error(
					t("commands.seo.unknownSeoCategory", {
						value: JSON.stringify(value),
					}),
				);
			return category;
		}),
	);
}

export async function handleSeo(
	page: Page,
	options: {
		url?: string;
		checks?: Set<string>;
		score?: boolean;
		json?: boolean;
	} = {},
): Promise<Response> {
	try {
		if (options.url !== undefined) {
			await loadCheckPage(page, options.url);
		}

		const pageUrl = page.url();

		const data = await page.evaluate(() => {
			const result: Record<string, unknown> = {};

			// Meta tags
			const title = document.querySelector("title");
			result.title = title?.textContent?.trim() ?? null;
			result.titleLength = (result.title as string | null)?.length ?? 0;

			const desc = document.querySelector(
				'meta[name="description"]',
			) as HTMLMetaElement | null;
			result.description = desc?.content?.trim() ?? null;
			result.descriptionLength =
				(result.description as string | null)?.length ?? 0;

			const robots = document.querySelector(
				'meta[name="robots"]',
			) as HTMLMetaElement | null;
			result.robots = robots?.content ?? null;

			const canonical = document.querySelector(
				'link[rel="canonical"]',
			) as HTMLLinkElement | null;
			result.canonical = canonical?.href ?? null;

			const viewport = document.querySelector(
				'meta[name="viewport"]',
			) as HTMLMetaElement | null;
			result.viewport = viewport?.content ?? null;

			const lang = document.documentElement.getAttribute("lang");
			result.lang = lang;

			// Open Graph
			const ogTags: Record<string, string> = {};
			for (const el of document.querySelectorAll('meta[property^="og:"]')) {
				const prop = (el as HTMLMetaElement).getAttribute("property");
				const content = (el as HTMLMetaElement).content;
				if (prop && content) ogTags[prop] = content;
			}
			result.openGraph = ogTags;

			// Twitter Card
			const twTags: Record<string, string> = {};
			for (const el of document.querySelectorAll('meta[name^="twitter:"]')) {
				const name = (el as HTMLMetaElement).name;
				const content = (el as HTMLMetaElement).content;
				if (name && content) twTags[name] = content;
			}
			result.twitterCard = twTags;

			// Headings — collect in DOM order to preserve hierarchy
			const headings: { level: number; text: string }[] = [];
			const headingEls = document.querySelectorAll("h1, h2, h3, h4, h5, h6");
			for (const el of headingEls) {
				headings.push({
					level: Number.parseInt(el.tagName.slice(1), 10),
					text: (el as HTMLElement).innerText?.trim().slice(0, 101) ?? "",
				});
			}
			result.headings = headings;

			// Images
			const images = document.querySelectorAll("img");
			const imgStats = {
				total: images.length,
				missingAlt: 0,
				missingAltSources: [] as string[],
				missingDimensions: 0,
			};
			for (const img of images) {
				if (!img.hasAttribute("alt")) {
					imgStats.missingAlt++;
					imgStats.missingAltSources.push(
						(img.src ?? img.getAttribute("data-src") ?? "").slice(0, 80),
					);
				}
				if (!img.hasAttribute("width") || !img.hasAttribute("height")) {
					imgStats.missingDimensions++;
				}
			}
			result.images = imgStats;

			// Links
			const links = document.querySelectorAll("a[href]");
			let internal = 0;
			let external = 0;
			const genericTexts: string[] = [];
			const origin = window.location.origin;
			for (const a of links) {
				const href = (a as HTMLAnchorElement).href;
				const text = (a as HTMLElement).innerText?.trim() ?? "";
				if (href.startsWith(origin) || href.startsWith("/")) {
					internal++;
				} else {
					external++;
				}
				if (
					[
						/* i18n-technical: Machine-readable syntax or value */ "click here",
						/* i18n-technical: Machine-readable syntax or value */ "read more",
						/* i18n-technical: Machine-readable syntax or value */ "learn more",
						"here",
					].includes(text.toLowerCase())
				) {
					genericTexts.push(text);
				}
			}
			result.links = {
				internal,
				external,
				genericTexts,
			};

			// Structured data
			const jsonLd: unknown[] = [];
			for (const script of document.querySelectorAll(
				'script[type="application/ld+json"]',
			)) {
				try {
					jsonLd.push(JSON.parse(script.textContent ?? ""));
				} catch {
					// ignore invalid JSON-LD
				}
			}
			result.structuredData = jsonLd;

			// HTTPS
			result.isHttps = window.location.protocol === "https:";

			return result;
		});

		// Build checks
		const checks: SeoCheck[] = [];

		// Title
		if (!data.title) {
			checks.push({
				category: "meta",
				name: "title",
				status: "fail",
				recommendation: t("commands.seo.addTitleTag"),
			});
		} else {
			const length = data.titleLength as number;
			const warn = length < 30 || length > 70;
			const { content: title, truncated } = limitContent(
				data.title as string,
				warn ? 60 : 70,
			);
			checks.push({
				category: "meta",
				name: "title",
				status: warn ? "warn" : "pass",
				value: { title, length, truncated },
				display: t("commands.seo.titleLength", {
					title: truncated ? `${title}...` : title,
					length,
				}),
				recommendation:
					length < 30
						? t("commands.seo.titleShortAimCharacters")
						: length > 70
							? t("commands.seo.titleLongKeepUnderCharacters")
							: undefined,
			});
		}
		// Description
		if (!data.description) {
			checks.push({
				category: "meta",
				name: "description",
				status: "fail",
				recommendation: t("commands.seo.addMetaNameDescriptionContent"),
			});
		} else {
			const length = data.descriptionLength as number;
			checks.push({
				category: "meta",
				name: "description",
				status: length < 120 || length > 170 ? "warn" : "pass",
				value: { length },
				display: t("commands.seo.descriptionLength", { length }),
				recommendation:
					length < 120
						? t("commands.seo.descriptionShortAimCharacters")
						: length > 170
							? t("commands.seo.descriptionLongKeepUnderCharacters")
							: undefined,
			});
		}
		// Canonical
		if (!data.canonical) {
			checks.push({
				category: "meta",
				name: "canonical",
				status: "warn",
				recommendation: t("commands.seo.addLinkRelCanonicalHref"),
			});
		} else {
			checks.push({
				category: "meta",
				name: "canonical",
				status: "pass",
				value: data.canonical as string,
			});
		}

		// Viewport
		if (!data.viewport) {
			checks.push({
				category: "meta",
				name: "viewport",
				status: "fail",
				recommendation: t("commands.seo.addMetaNameViewportContentWidth"),
			});
		} else {
			checks.push({
				category: "meta",
				name: "viewport",
				status: "pass",
				value: data.viewport as string,
			});
		}

		// Language
		if (!data.lang) {
			checks.push({
				category: "technical",
				name: "language",
				status: "warn",
				recommendation: t("commands.seo.addLangAttributeHtmlLangEn"),
			});
		} else {
			checks.push({
				category: "technical",
				name: "language",
				status: "pass",
				value: data.lang as string,
			});
		}

		// HTTPS
		checks.push({
			category: "technical",
			name: "https",
			value: Boolean(data.isHttps),
			status: data.isHttps ? "pass" : "warn",
			recommendation: data.isHttps
				? undefined
				: t("commands.seo.serveOverHttpsSecurityAndSeo"),
		});

		// Headings
		const headings = data.headings as { level: number; text: string }[];
		const h1s = headings.filter((h) => h.level === 1);
		const [firstH1] = h1s;
		if (!firstH1) {
			checks.push({
				category: "headings",
				name: "h1",
				value: { count: 0 },
				status: "fail",
				recommendation: t("commands.seo.addExactlyOneH1Element"),
			});
		} else if (h1s.length > 1) {
			checks.push({
				category: "headings",
				name: "h1",
				status: "warn",
				value: { count: h1s.length },
				display: t("commands.seo.h1TagsFound", { length: h1s.length }),
				recommendation: t("commands.seo.useOnlyOneH1PerPage"),
			});
		} else {
			const { content: text, truncated } = limitContent(firstH1.text, 100);
			checks.push({
				category: "headings",
				name: "h1",
				status: "pass",
				value: { count: 1, text, truncated },
				display: `"${text}"`,
			});
		}

		// Heading hierarchy — headings are already in DOM order
		let hasSkip = false;
		for (const [index, heading] of headings.entries()) {
			const previous = headings[index - 1];
			if (previous && heading.level > previous.level + 1) {
				hasSkip = true;
				break;
			}
		}
		checks.push({
			category: "headings",
			name: "hierarchy",
			status: hasSkip ? "warn" : "pass",
			value: { count: headings.length, hasSkip },
			display: t("commands.seo.headingCount", { count: headings.length }),
			recommendation: hasSkip
				? t("commands.seo.headingLevelsSkipEGH1")
				: undefined,
		});

		// Images
		const imgs = data.images as {
			total: number;
			missingAlt: number;
			missingAltSources: string[];
			missingDimensions: number;
		};
		if (imgs.total > 0) {
			if (imgs.missingAlt > 0) {
				checks.push({
					category: "images",
					name: "altText",
					status: "fail",
					value: { total: imgs.total, missingAlt: imgs.missingAlt },
					display: t("commands.seo.missingAlt", {
						missingAlt: imgs.missingAlt,
						total: imgs.total,
					}),
					recommendation: t("commands.seo.addAltTextImages", {
						missingAlt: imgs.missingAlt,
					}),
				});
			} else {
				checks.push({
					category: "images",
					name: "altText",
					status: "pass",
					value: { total: imgs.total, missingAlt: 0 },
					display: t("commands.seo.imagesAllHaveAlt", { total: imgs.total }),
				});
			}

			if (imgs.missingDimensions > 0) {
				checks.push({
					category: "images",
					name: "dimensions",
					status: "warn",
					value: {
						total: imgs.total,
						missingDimensions: imgs.missingDimensions,
					},
					display: t("commands.seo.missingWidthHeight", {
						missingDimensions: imgs.missingDimensions,
					}),
					recommendation: t("commands.seo.addWidthAndHeightAttributesPrevent"),
				});
			}
		}

		// Links
		const links = data.links as {
			internal: number;
			external: number;
			genericTexts: string[];
		};
		checks.push({
			category: "links",
			name: "internalLinks",
			status: "pass",
			value: { internal: links.internal, external: links.external },
			display: t("commands.seo.linkCounts", {
				internal: links.internal,
				external: links.external,
			}),
		});
		if (links.genericTexts.length > 0) {
			checks.push({
				category: "links",
				name: "linkTextQuality",
				status: "warn",
				value: links.genericTexts.length,
				display: t("commands.seo.genericLinks", {
					length: links.genericTexts.length,
				}),
				recommendation: t("commands.seo.avoidGenericLinkTextLikeClick"),
			});
		}

		// Structured data
		const structured = data.structuredData as unknown[];
		if (structured.length > 0) {
			checks.push({
				category: "structuredData",
				name: "jsonLd",
				status: "pass",
				value: structured.length,
				display: t("commands.seo.schemaCount", { count: structured.length }),
			});
		} else {
			checks.push({
				category: "structuredData",
				name: "jsonLd",
				status: "warn",
				recommendation: t("commands.seo.addStructuredDataJsonLdRich"),
			});
		}

		// Open Graph
		const og = data.openGraph as Record<string, string>;
		const ogKeys = Object.keys(og);
		if (ogKeys.length >= 4) {
			checks.push({
				category: "social",
				name: "openGraph",
				status: "pass",
				value: ogKeys,
				display: ogKeys.join(", "),
			});
		} else if (ogKeys.length > 0) {
			checks.push({
				category: "social",
				name: "openGraph",
				status: "warn",
				value: ogKeys,
				display: ogKeys.join(", "),
				recommendation: t("commands.seo.addOgTitleOgDescriptionOg"),
			});
		} else {
			checks.push({
				category: "social",
				name: "openGraph",
				status: "warn",
				recommendation: t("commands.seo.addOpenGraphMetaTagsSocial"),
			});
		}

		// Score
		let score = 0;
		let maxScore = 0;
		const selected = options.checks
			? checks.filter(({ category }) => options.checks?.has(category))
			: checks;
		for (const check of selected) {
			maxScore += 2;
			if (check.status === "pass") score += 2;
			else if (check.status === "warn") score += 1;
		}
		const normalizedScore =
			maxScore > 0 ? Math.round((score / maxScore) * 100) : null;

		const report: SeoReport = {
			url: pageUrl,
			checks: selected,
			...(options.score && { score: normalizedScore }),
		};

		if (options.json) {
			return jsonResponse({
				...report,
				checks: selected.map(({ category, name, status, value }) => ({
					category,
					name,
					status,
					value: value ?? null,
				})),
			});
		}

		return { ok: true, data: formatSeoReport(report) };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return { ok: false, error: t("commands.seo.seoAuditFailed", { message }) };
	}
}

function formatSeoReport(report: SeoReport): string {
	const lines: string[] = [];
	lines.push(t("commands.seo.seoAudit", { url: report.url }));
	lines.push("=".repeat(50));
	lines.push("");

	// Group by category
	const groups = new Map<SeoCheck["category"], SeoCheck[]>();
	for (const check of report.checks) {
		const list = groups.get(check.category) ?? [];
		list.push(check);
		groups.set(check.category, list);
	}

	for (const [cat, checks] of groups) {
		lines.push(categories[cat]());
		for (const check of checks) {
			const icon =
				check.status === "pass"
					? "PASS"
					: check.status === "warn"
						? "WARN"
						: "FAIL";
			let line = `  [${icon}] ${names[check.name]()}`;
			const description =
				check.display ??
				(typeof check.value === "string" ? check.value : undefined);
			if (description) line += ` — ${description}`;
			lines.push(line);
			if (check.recommendation) {
				lines.push(`         ${check.recommendation}`);
			}
		}
		lines.push("");
	}

	if (report.score !== undefined)
		lines.push(
			report.score === null
				? t("commands.seo.scoreUnavailable")
				: t("commands.seo.score", { score: report.score }),
		);
	return lines.join("\n");
}
