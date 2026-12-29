import { t } from "@boathook/i18n";
import type { JSHandle, Page } from "playwright";
import { driverOptions } from "../../browser/driver.ts";
import { refLocator, resolveRef } from "../../browser/refs.ts";
import type { Response } from "../../ipc/protocol.ts";
import { jsonResponse } from "../../ipc/result.ts";

export const a11yStandards = [
	"wcag2a",
	"wcag2aa",
	"wcag21a",
	"wcag21aa",
	"wcag22aa",
	"best-practice",
] as const;

const standardTags: Record<(typeof a11yStandards)[number], string[]> = {
	wcag2a: ["wcag2a"],
	wcag2aa: ["wcag2a", "wcag2aa"],
	wcag21a: ["wcag2a", "wcag21a"],
	wcag21aa: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"],
	wcag22aa: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"],
	"best-practice": ["best-practice"],
};

const SEVERITY_ORDER = ["critical", "serious", "moderate", "minor"] as const;

type AxeNode = {
	html: string;
	target: (string | string[])[];
	failureSummary?: string;
};

type AxeViolation = {
	id: string;
	impact?: string;
	description: string;
	help: string;
	helpUrl: string;
	nodes: AxeNode[];
	error?: { name: string; message: string };
};

type AxeBuilderFactory = (opts: { page: Page }) => {
	setLegacyMode: () => unknown;
	withTags: (tags: string[]) => unknown;
	include: (selector: string) => unknown;
	exclude: (selector: string) => unknown;
	analyze: () => Promise<{
		violations: AxeViolation[];
		incomplete: AxeViolation[];
	}>;
};

function structuredRule(rule: AxeViolation) {
	return {
		id: rule.id,
		impact: rule.impact ?? null,
		description: rule.description,
		help: rule.help,
		helpUrl: rule.helpUrl,
		nodeCount: rule.nodes.length,
		nodes: rule.nodes.map((node) => ({
			target: node.target,
			html: node.html,
			failureSummary: node.failureSummary ?? null,
		})),
		...(rule.error
			? { error: { name: rule.error.name, message: rule.error.message } }
			: {}),
	};
}

export async function handleA11y(
	page: Page,
	{
		selector,
		standard,
		exclude: excludeSelector,
	}: {
		selector?: string;
		standard?: (typeof a11yStandards)[number];
		exclude?: string;
	},
	axeFactory?: AxeBuilderFactory,
	options?: { json?: boolean },
): Promise<Response> {
	const jsonOutput = options?.json ?? false;
	let includeSelector = selector;
	// Resolve @ref to a CSS selector via the element's unique path
	if (selector?.startsWith("@")) {
		const resolved = resolveRef(selector);
		if ("error" in resolved) {
			return { ok: false, error: resolved.error };
		}

		try {
			const locator = refLocator(page, resolved);

			// Generate a unique CSS selector for the element
			const cssSelector = await locator.evaluate(
				(el: Element, topDocumentRequired) => {
					if (window !== window.top || el.getRootNode() !== document)
						throw new Error(topDocumentRequired);
					if (el === document.documentElement) return "html";
					const parts: string[] = [];
					let current: Element | null = el;
					while (current && current !== document.documentElement) {
						let selector = current.tagName.toLowerCase();
						if (
							current.id &&
							current.getRootNode() === document &&
							document.querySelectorAll(`#${CSS.escape(current.id)}`).length ===
								1
						) {
							selector = `#${CSS.escape(current.id)}`;
							parts.unshift(selector);
							break;
						}
						const parent: Element | null = current.parentElement;
						if (parent) {
							const siblings = Array.from(parent.children).filter(
								(c) => c.tagName === current?.tagName,
							);
							if (siblings.length > 1) {
								const idx = siblings.indexOf(current) + 1;
								selector += `:nth-of-type(${idx})`;
							}
						}
						parts.unshift(selector);
						current = parent;
					}
					return parts.join(" > ");
				},
				t("commands.a11y.topDocumentRequired"),
				driverOptions(),
			);

			includeSelector = cssSelector;
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			return { ok: false, error: message };
		}
	}

	const savedAxe: JSHandle<PropertyDescriptor | undefined>[] = [];
	try {
		// Axe owns this global during its scan. Preserve the evaluation world's
		// value for scripts that use the page after the scan.
		if (!axeFactory) {
			for (const frame of page.frames()) {
				savedAxe.push(
					await frame.evaluateHandle((axeGlobalUnavailable) => {
						const previous = Object.getOwnPropertyDescriptor(window, "axe");
						if (!Reflect.deleteProperty(window, "axe"))
							throw new Error(axeGlobalUnavailable);
						return previous;
					}, t("commands.a11y.axeGlobalUnavailable")),
				);
			}
		}
		const builder = axeFactory
			? axeFactory({ page })
			: new (await import("@axe-core/playwright")).default({ page });
		// The official legacy mode scans same-origin frames without opening a page.
		builder.setLegacyMode();

		if (standard) {
			builder.withTags(standardTags[standard]);
		}
		if (includeSelector) {
			builder.include(includeSelector);
		}
		if (excludeSelector) {
			builder.exclude(excludeSelector);
		}

		const results = await builder.analyze();
		const violations = results.violations as AxeViolation[];
		const incomplete = results.incomplete as AxeViolation[];

		if (jsonOutput) {
			return jsonResponse({
				coverage: { crossOriginFrames: "not-checked" },
				violations: violations.map(structuredRule),
				incomplete: incomplete.map(structuredRule),
				summary: {
					total: violations.length,
					incomplete: incomplete.length,
					critical: violations.filter((v) => v.impact === "critical").length,
					serious: violations.filter((v) => v.impact === "serious").length,
					moderate: violations.filter((v) => v.impact === "moderate").length,
					minor: violations.filter((v) => v.impact === "minor").length,
				},
			});
		}

		if (violations.length === 0 && incomplete.length === 0) {
			return {
				ok: true,
				data: `${t("commands.handler.noAccessibilityViolationsFound")}\n\n${t("commands.a11y.crossOriginNotChecked")}`,
			};
		}

		const parts = [t("commands.a11y.crossOriginNotChecked")];
		if (violations.length) parts.push(formatViolations(violations));
		if (incomplete.length) {
			parts.push(t("commands.a11y.needsReview", { count: incomplete.length }));
			parts.push(formatRules(incomplete));
		}
		return { ok: true, data: parts.join("\n\n") };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return { ok: false, error: message };
	} finally {
		await Promise.all(
			savedAxe.map(async (saved) => {
				try {
					await saved.evaluate((previous) => {
						if (previous) Object.defineProperty(window, "axe", previous);
						else Reflect.deleteProperty(window, "axe");
					});
				} catch {
					// Navigation may have retired the saved document.
				} finally {
					await saved.dispose().catch(() => {});
				}
			}),
		);
	}
}

function formatViolations(violations: AxeViolation[]): string {
	const count = violations.length;
	return `${t(count === 1 ? "commands.a11y.violationOne" : "commands.a11y.violationMany", { count })}\n\n${formatRules(violations)}`;
}

function formatRules(violations: AxeViolation[]): string {
	const lines: string[] = [];

	// Group by severity
	const grouped = new Map<string, AxeViolation[]>();
	for (const v of violations) {
		const impact = v.impact ?? "unknown";
		if (!grouped.has(impact)) {
			grouped.set(impact, []);
		}
		grouped.get(impact)?.push(v);
	}

	// Detail by severity
	for (const severity of [...SEVERITY_ORDER, "unknown"] as const) {
		const group = grouped.get(severity);
		if (!group || group.length === 0) continue;

		lines.push(`[${severity.toUpperCase()}]`);
		for (const v of group) {
			const nodeCount = v.nodes.length;
			lines.push(`  ${v.id}: ${v.help} (${nodeCount})`);
			if (v.error) lines.push(`    ${v.error.message}`);
			// Show first few failing elements
			const maxNodes = 3;
			for (const node of v.nodes.slice(0, maxNodes)) {
				lines.push(`    ${JSON.stringify(node.target)}: ${node.html}`);
				if (node.failureSummary) lines.push(`    ${node.failureSummary}`);
			}
			if (nodeCount > maxNodes) {
				lines.push(
					t("commands.handler.andMore", { nodeCount: nodeCount - maxNodes }),
				);
			}
			lines.push(`    ${v.helpUrl}`);
		}
		lines.push("");
	}

	return lines.join("\n").trimEnd();
}
