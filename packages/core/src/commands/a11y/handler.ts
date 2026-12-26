import AxeBuilder from "@axe-core/playwright";
import { t } from "@boathook/i18n";
import type { JSHandle, Page } from "playwright";
import { getFullAXTreeViaCDP } from "../../browser/cdp-accessibility.ts";
import { driverOptions } from "../../browser/driver.ts";
import { refLocator, resolveRef } from "../../browser/refs.ts";
import type { Response } from "../../ipc/protocol.ts";
import { jsonResponse } from "../../ipc/result.ts";
import { limitContent } from "../text.ts";

export const a11yStandards = [
	"wcag2a",
	"wcag2aa",
	"wcag21a",
	"wcag21aa",
	"wcag22aa",
	"best-practice",
] as const;

const SEVERITY_ORDER = ["critical", "serious", "moderate", "minor"] as const;

type AxeNode = {
	html: string;
	target: string[];
	failureSummary?: string;
};

type AxeViolation = {
	id: string;
	impact?: string;
	description: string;
	help: string;
	helpUrl: string;
	nodes: AxeNode[];
};

type AxeBuilderFactory = (opts: { page: Page }) => {
	withTags: (tags: string[]) => unknown;
	include: (selector: string) => unknown;
	exclude: (selector: string) => unknown;
	analyze: () => Promise<{ violations: AxeViolation[] }>;
};

export async function auditCoverage(
	page: Page,
	json: boolean,
): Promise<Response> {
	const { computeA11yCoverage, formatCoverageReport } = await import(
		"./coverage.ts"
	);
	const result = await computeA11yCoverage(page);
	if (json) return jsonResponse(result);
	return { ok: true, data: formatCoverageReport(result) };
}

export async function auditTree(page: Page, json: boolean): Promise<Response> {
	try {
		const children = await getFullAXTreeViaCDP(page);
		if (!json && children.length === 0)
			return { ok: true, data: t("commands.handler.emptyAccessibilityTree") };
		const snapshot: A11yNode = { role: "WebArea", children };
		if (json) return jsonResponse(snapshot, 2);
		return { ok: true, data: formatA11yTree(snapshot, 0) };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return {
			ok: false,
			error: t("commands.handler.failedExportAccessibilityTree", { message }),
		};
	}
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
			: new AxeBuilder({ page });

		if (standard) {
			builder.withTags([standard]);
		}
		if (includeSelector) {
			builder.include(includeSelector);
		}
		if (excludeSelector) {
			builder.exclude(excludeSelector);
		}

		const results = await builder.analyze();
		const violations = results.violations as AxeViolation[];

		if (jsonOutput) {
			return jsonResponse({
				violations: violations.map((v) => ({
					id: v.id,
					impact: v.impact,
					description: v.description,
					help: v.help,
					helpUrl: v.helpUrl,
					nodes: v.nodes.length,
				})),
				summary: {
					total: violations.length,
					critical: violations.filter((v) => v.impact === "critical").length,
					serious: violations.filter((v) => v.impact === "serious").length,
					moderate: violations.filter((v) => v.impact === "moderate").length,
					minor: violations.filter((v) => v.impact === "minor").length,
				},
			});
		}

		if (violations.length === 0) {
			return {
				ok: true,
				data: t("commands.handler.noAccessibilityViolationsFound"),
			};
		}

		return { ok: true, data: formatViolations(violations) };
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

	// Summary line
	const total = violations.length;
	const parts: string[] = [];
	for (const severity of SEVERITY_ORDER) {
		const count = grouped.get(severity)?.length ?? 0;
		if (count > 0) {
			parts.push(`${count} ${severity}`);
		}
	}
	lines.push(
		`${total} violation${total === 1 ? "" : "s"} found (${parts.join(", ")})`,
	);
	lines.push("");

	// Detail by severity
	for (const severity of SEVERITY_ORDER) {
		const group = grouped.get(severity);
		if (!group || group.length === 0) continue;

		lines.push(`[${severity.toUpperCase()}]`);
		for (const v of group) {
			const nodeCount = v.nodes.length;
			lines.push(
				`  ${v.id}: ${v.help} (${nodeCount} element${nodeCount === 1 ? "" : "s"})`,
			);
			// Show first few failing elements
			const maxNodes = 3;
			for (const node of v.nodes.slice(0, maxNodes)) {
				lines.push(`    ${node.target.join(", ")}: ${node.html}`);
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

type A11yNode = {
	role?: string;
	name?: string;
	children?: A11yNode[];
	focused?: boolean;
	level?: number;
};

function formatA11yTree(node: A11yNode, depth: number): string {
	const lines: string[] = [];
	const indent = "  ".repeat(depth);
	const role = node.role ?? "unknown";
	const name = node.name ? ` "${node.name}"` : "";
	const focused = node.focused ? " [focused]" : "";
	const level = node.level ? ` [level=${node.level}]` : "";
	lines.push(`${indent}${role}${name}${level}${focused}`);
	if (node.children) {
		for (const child of node.children) {
			lines.push(formatA11yTree(child, depth + 1));
		}
	}
	return lines.join("\n");
}

export async function auditTabOrder(
	page: Page,
	json: boolean,
): Promise<Response> {
	const focusedElements: {
		index: number;
		role: string;
		name: string;
		visible: boolean;
	}[] = [];

	const original = await page.evaluateHandle(() => {
		let active = document.activeElement;
		while (active?.shadowRoot?.activeElement)
			active = active.shadowRoot.activeElement;
		const state = { active, x: scrollX, y: scrollY };
		const body = document.body;
		const previous = body.getAttribute("tabindex");
		body.tabIndex = -1;
		body.focus({ preventScroll: true });
		if (previous === null) body.removeAttribute("tabindex");
		else body.setAttribute("tabindex", previous);
		return state;
	});
	try {
		// Get all focusable elements
		const focusable = await page.evaluate(() => {
			const els = document.querySelectorAll(
				'a[href], button, input, select, textarea, [tabindex]:not([tabindex="-1"])',
			);
			return Array.from(els).map((el, i) => ({
				index: i,
				tag: el.tagName.toLowerCase(),
				role: el.getAttribute("role") ?? el.tagName.toLowerCase(),
				name:
					el.getAttribute("aria-label") ??
					(el as HTMLElement).innerText?.trim().slice(0, 40) ??
					"",
				hasTabIndex: el.hasAttribute("tabindex"),
				tabIndex: (el as HTMLElement).tabIndex,
			}));
		});

		// Tab through elements (up to 50)
		const maxTabs = Math.min(focusable.length, 50);
		for (let i = 0; i < maxTabs; i++) {
			await page.keyboard.press("Tab");
			const active = await page.evaluate(() => {
				const el = document.activeElement;
				if (!el || el === document.body) return null;
				const computed = getComputedStyle(el);
				const hasOutline =
					computed.outlineStyle !== "none" && computed.outlineWidth !== "0px";
				const hasBorder = computed.borderStyle !== "none";
				return {
					tag: el.tagName.toLowerCase(),
					role: el.getAttribute("role") ?? el.tagName.toLowerCase(),
					name:
						el.getAttribute("aria-label") ??
						(el as HTMLElement).innerText?.trim().slice(0, 40) ??
						"",
					visible: hasOutline || hasBorder,
				};
			});

			if (active) {
				focusedElements.push({
					index: i + 1,
					role: active.role,
					name: active.name,
					visible: active.visible,
				});
			}
		}

		if (json) {
			return jsonResponse({
				tabOrder: focusedElements,
				totalFocusable: focusable.length,
				noFocusIndicator: focusedElements.filter((e) => !e.visible).length,
			});
		}

		const lines = [
			t("commands.handler.keyboardTabOrderElements", {
				length: focusedElements.length,
			}),
		];
		for (const el of focusedElements) {
			const vis = el.visible
				? t("commands.handler.visibleFocus")
				: t("commands.handler.noVisibleFocusIndicator");
			lines.push(`  ${el.index}. [${el.role}] "${el.name}" — ${vis}`);
		}

		const noVis = focusedElements.filter((e) => !e.visible).length;
		const unreachable = focusable.length - focusedElements.length;

		lines.push("");
		if (noVis > 0) {
			lines.push(t("commands.handler.warnElementSHaveNoVisible", { noVis }));
		}
		if (unreachable > 0) {
			lines.push(
				t("commands.handler.warnFocusableElementSNotReached", { unreachable }),
			);
		}
		if (noVis === 0 && unreachable === 0) {
			lines.push(t("commands.handler.passAllElementsReachableVisibleFocus"));
		}

		return { ok: true, data: lines.join("\n") };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return {
			ok: false,
			error: t("commands.handler.tabOrderAuditFailed", { message }),
		};
	} finally {
		try {
			await original.evaluate(({ active, x, y }) => {
				if (
					(active instanceof HTMLElement || active instanceof SVGElement) &&
					active.isConnected
				)
					active.focus({ preventScroll: true });
				if (scrollX !== x || scrollY !== y)
					scrollTo({ left: x, top: y, behavior: "instant" });
			});
		} catch {
			// A replaced document has its own focus and scroll state.
		} finally {
			await original.dispose().catch(() => {});
		}
	}
}

export async function auditHeadings(
	page: Page,
	json: boolean,
): Promise<Response> {
	const previews = await page.evaluate(() => {
		const result: { level: number; text: string }[] = [];
		// querySelectorAll returns elements in document order, which the
		// heading-skip check below depends on
		for (const el of document.querySelectorAll("h1,h2,h3,h4,h5,h6")) {
			result.push({
				level: Number.parseInt(el.tagName.slice(1), 10),
				text: (el as HTMLElement).innerText?.trim().slice(0, 81) ?? "",
			});
		}
		return result;
	});

	// One extra code unit distinguishes a full preview from a longer heading.
	const headings = previews.map(({ level, text }) => {
		const { content, truncated } = limitContent(text, 80);
		return { level, text: content, truncated };
	});
	// Check for issues
	const h1Count = headings.filter((h) => h.level === 1).length;
	const issues: (
		| { code: "MISSING_H1" | "MULTIPLE_H1"; count: number }
		| { code: "HEADING_LEVEL_SKIPPED"; index: number; from: number; to: number }
	)[] = [];
	if (h1Count !== 1)
		issues.push({
			code: h1Count === 0 ? "MISSING_H1" : "MULTIPLE_H1",
			count: h1Count,
		});
	for (const [index, heading] of headings.entries()) {
		const previous = headings[index - 1];
		if (previous && heading.level > previous.level + 1)
			issues.push({
				code: "HEADING_LEVEL_SKIPPED",
				index,
				from: previous.level,
				to: heading.level,
			});
	}
	if (json) return jsonResponse({ headings, issues });

	const lines = [t("commands.handler.headingHierarchy")];
	for (const h of headings) {
		const indent = "  ".repeat(h.level);
		lines.push(`${indent}H${h.level}: ${h.text}`);
	}
	lines.push("");
	if (issues.length > 0) {
		for (const issue of issues) {
			const message =
				issue.code === "HEADING_LEVEL_SKIPPED"
					? t("commands.handler.headingSkipHHAt", {
							level: issue.from,
							level2: issue.to,
							text: limitContent(headings[issue.index]?.text ?? "", 30).content,
						})
					: issue.code === "MISSING_H1"
						? t("commands.handler.missingH1")
						: t("commands.handler.multipleH1", { count: issue.count });
			lines.push(`[WARN] ${message}`);
		}
	} else {
		lines.push(t("commands.handler.passHeadingHierarchyCorrect"));
	}

	return { ok: true, data: lines.join("\n") };
}
