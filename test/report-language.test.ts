import { expect, test } from "bun:test";
import { withLanguage } from "@boathook/i18n";
import type { Page } from "playwright";
import { auditHeadings } from "../packages/core/src/commands/a11y/handler.ts";
import type { PageInvocation } from "../packages/core/src/commands/definitions/definition.ts";
import { diagnosticsCommands } from "../packages/core/src/commands/definitions/diagnostics.ts";
import { prepareCli } from "./support/commands.ts";

const url = "http://fixture.test/";
const h1 = { level: 1, text: "第一章" };
const secondH1 = { level: 1, text: "第二章" };
const h2 = { level: 2, text: "简介" };
const h3 = { level: 3, text: "Details" };
const facts = {
	title: "页面".repeat(40),
	titleLength: 80,
	description: "d".repeat(120),
	descriptionLength: 120,
	canonical: null,
	viewport: "width=device-width",
	lang: "zh-CN",
	isHttps: false,
	headings: [h1, h3],
	images: { total: 3, missingAlt: 1, missingDimensions: 2 },
	links: { internal: 2, external: 1, genericTexts: ["here"] },
	structuredData: [{ "@type": "Article" }],
	openGraph: { "og:title": "第一章" },
};

function pageWith(result: unknown) {
	return {
		url: () => url,
		evaluate: async () => structuredClone(result),
	} as unknown as Page;
}

function seo(args: string[], json = true, page = pageWith(facts)) {
	const action = prepareCli(diagnosticsCommands.seo, "seo", args);
	if (!action.ok) throw new Error(action.error);
	if (!("read" in action))
		throw new Error("Expected a current-page SEO report");
	return action.read({ page, request: { json } } as PageInvocation);
}

function check(category: string, name: string, status: string, value: unknown) {
	return { category, name, status, value };
}

const checks = [
	check("meta", "title", "warn", {
		title: "页面".repeat(30),
		length: 80,
		truncated: true,
	}),
	check("meta", "description", "pass", { length: 120 }),
	check("meta", "canonical", "warn", null),
	check("meta", "viewport", "pass", "width=device-width"),
	check("technical", "language", "pass", "zh-CN"),
	check("technical", "https", "warn", false),
	check("headings", "h1", "pass", {
		count: 1,
		text: "第一章",
		truncated: false,
	}),
	check("headings", "hierarchy", "warn", { count: 2, hasSkip: true }),
	check("images", "altText", "fail", { total: 3, missingAlt: 1 }),
	check("images", "dimensions", "warn", { total: 3, missingDimensions: 2 }),
	check("links", "internalLinks", "pass", { internal: 2, external: 1 }),
	check("links", "linkTextQuality", "warn", 1),
	check("structuredData", "jsonLd", "pass", 1),
	check("social", "openGraph", "warn", ["og:title"]),
];

test.each([
	"en",
	"zh-CN",
])("seo keeps check IDs, values and filtered scores in %s", (language) =>
	withLanguage(language, async () => {
		expect(await seo(["--score"])).toEqual({
			ok: true,
			format: "json",
			data: { url, checks, score: 68 },
		});
		for (const [category, score] of Object.entries({
			meta: 75,
			headings: 75,
			images: 25,
			links: 75,
		})) {
			expect(await seo(["--check", category, "--score"])).toEqual({
				ok: true,
				format: "json",
				data: {
					url,
					checks: checks.filter((item) => item.category === category),
					score,
				},
			});
		}
		const text = await seo(["--check", "images"], false);
		expect(text).toMatchObject({
			ok: true,
			data: expect.stringContaining(
				language === "en" ? "1/3 missing alt" : "1/3 缺少 alt 属性",
			),
		});
	}));

test.each([
	"en",
	"zh-CN",
])("seo reports a missing title and missing or multiple H1s in %s", (language) =>
	withLanguage(language, async () => {
		const page = pageWith({
			...facts,
			title: null,
			titleLength: 0,
			headings: [],
		});
		expect(await seo(["--check", "Meta, Headings"], true, page)).toEqual({
			ok: true,
			format: "json",
			data: {
				url,
				checks: [
					check("meta", "title", "fail", null),
					...checks.filter(
						({ category, name }) => category === "meta" && name !== "title",
					),
					check("headings", "h1", "fail", { count: 0 }),
					check("headings", "hierarchy", "pass", { count: 0, hasSkip: false }),
				],
			},
		});
		const multiple = pageWith({ ...facts, headings: [h1, h2, secondH1] });
		expect(await seo(["--check", "headings"], true, multiple)).toEqual({
			ok: true,
			format: "json",
			data: {
				url,
				checks: [
					check("headings", "h1", "warn", { count: 2 }),
					check("headings", "hierarchy", "pass", { count: 3, hasSkip: false }),
				],
			},
		});
	}));

test.each([
	[
		"missing H1",
		[h2],
		[{ code: "MISSING_H1", count: 0 }],
		"No H1 found",
		"未发现 H1 标题",
	],
	[
		"multiple H1s",
		[h1, h2, secondH1],
		[{ code: "MULTIPLE_H1", count: 2 }],
		"Multiple H1 tags (2)",
		"发现多个 H1 标题（2 个）",
	],
	[
		"skipped level",
		[h1, h3, h2],
		[{ code: "HEADING_LEVEL_SKIPPED", index: 1, from: 1, to: 3 }],
		'Heading skip: H1 -> H3 at "Details"',
		'标题跳转：H1 -> H3 在 "Details"',
	],
	[
		"valid hierarchy",
		[h1, h2, h3],
		[],
		"[PASS] Heading hierarchy is correct",
		"[PASS] 标题层级正确",
	],
] as const)("a11y headings separates %s data from the translated report", async (_case, headings, issues, en, zh) => {
	const page = pageWith(headings);
	for (const [language, message] of [
		["en", en],
		["zh-CN", zh],
	] as const) {
		expect(
			await withLanguage(language, () => auditHeadings(page, true)),
		).toEqual({
			ok: true,
			format: "json",
			data: {
				headings: headings.map((h) => ({ ...h, truncated: false })),
				issues,
			},
		});
		expect(
			await withLanguage(language, () => auditHeadings(page, false)),
		).toMatchObject({
			ok: true,
			data: expect.stringContaining(message),
		});
	}
});
