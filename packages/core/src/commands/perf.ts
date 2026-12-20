import { t } from "@boathook/i18n";
import type { Page } from "playwright";
import type { Response } from "../ipc/protocol.ts";
import { jsonResponse } from "../ipc/result.ts";

type PerfMetrics = {
	ttfb: number;
	fcp: number;
	lcp: number;
	cls: number;
	domContentLoaded: number;
	load: number;
	resourceCount: number;
	transferSize: number;
};

type BudgetRule = {
	metric: string;
	threshold: number;
};

const budgetMetrics = new Set(["ttfb", "fcp", "lcp", "cls", "dcl", "load"]);

export function parseBudget(raw?: string): BudgetRule[] {
	if (raw === undefined) return [];
	const seen = new Set<string>();
	return raw.split(",").map((part) => {
		const [metric, value] = part.split("=").map((field) => field.trim());
		if (!metric || !budgetMetrics.has(metric) || seen.has(metric))
			throw new Error(
				t("commands.perf.unknownOrRepeatedBudgetMetricIn", {
					part: JSON.stringify(part),
				}),
			);
		if (
			!value ||
			part.split("=").length !== 2 ||
			!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(value) ||
			!Number.isFinite(Number(value))
		)
			throw new Error(
				t("commands.perf.expectedNonNegativeBudgetThreshold", { metric }),
			);
		seen.add(metric);
		return { metric, threshold: Number(value) };
	});
}

export function formatPerfResults(
	metrics: PerfMetrics,
	budget: BudgetRule[],
): string {
	const lines: string[] = [];

	lines.push(t("commands.perf.performanceMetrics"));
	lines.push("");
	lines.push(
		`  TTFB              ${formatMs(metrics.ttfb)}${budgetIndicator("ttfb", metrics.ttfb, budget)}`,
	);
	lines.push(
		`  FCP               ${formatMs(metrics.fcp)}${budgetIndicator("fcp", metrics.fcp, budget)}`,
	);
	lines.push(
		`  LCP               ${formatMs(metrics.lcp)}${budgetIndicator("lcp", metrics.lcp, budget)}`,
	);
	lines.push(
		`  CLS               ${metrics.cls < 0 ? "N/A" : metrics.cls.toFixed(3)}${budgetIndicator("cls", metrics.cls, budget)}`,
	);
	lines.push(
		t("commands.perf.domContentLoaded", {
			value: formatMs(metrics.domContentLoaded),
			value2: budgetIndicator("dcl", metrics.domContentLoaded, budget),
		}),
	);
	lines.push(
		t("commands.perf.pageLoad", {
			value: formatMs(metrics.load),
			value2: budgetIndicator("load", metrics.load, budget),
		}),
	);
	lines.push("");
	lines.push(`  Resources         ${metrics.resourceCount}`);
	lines.push(
		t("commands.perf.transferSize", {
			value: formatBytes(metrics.transferSize),
		}),
	);

	if (budget.length > 0) {
		const failures = checkBudget(metrics, budget);
		lines.push("");
		if (failures.length === 0) {
			lines.push(t("commands.perf.budgetAllMetricsWithinThresholds"));
		} else {
			lines.push(
				t("commands.perf.budgetViolation", {
					length: failures.length,
					suffix: failures.length === 1 ? "" : "s",
				}),
			);
			for (const f of failures) {
				lines.push(
					t("commands.perf.budgetFailed", {
						metric: f.metric,
						actual: f.actual,
						threshold: f.threshold,
					}),
				);
			}
		}
	}

	return lines.join("\n");
}

function formatMs(ms: number): string {
	if (ms < 0) return "N/A";
	return `${Math.round(ms)}ms`;
}

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes}B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

type BudgetFailure = {
	metric: string;
	actual: string;
	threshold: string;
};

function getMetricValue(
	metrics: PerfMetrics,
	metric: string,
): number | undefined {
	const map: Record<string, number> = {
		ttfb: metrics.ttfb,
		fcp: metrics.fcp,
		lcp: metrics.lcp,
		cls: metrics.cls,
		dcl: metrics.domContentLoaded,
		load: metrics.load,
	};
	return map[metric];
}

export function checkBudget(
	metrics: PerfMetrics,
	budget: BudgetRule[],
): BudgetFailure[] {
	const failures: BudgetFailure[] = [];

	for (const rule of budget) {
		if (!budgetMetrics.has(rule.metric)) {
			failures.push({
				metric: rule.metric.toUpperCase(),
				actual: "N/A",
				threshold: String(rule.threshold),
			});
			continue;
		}

		const value = getMetricValue(metrics, rule.metric);
		if (value === undefined || value < 0) {
			failures.push({
				metric: rule.metric.toUpperCase(),
				actual: "unavailable",
				threshold: String(rule.threshold),
			});
			continue;
		}

		if (value > rule.threshold) {
			const isMs = rule.metric !== "cls";
			failures.push({
				metric: rule.metric.toUpperCase(),
				actual: isMs ? `${Math.round(value)}ms` : value.toFixed(3),
				threshold: isMs
					? `${Math.round(rule.threshold)}ms`
					: rule.threshold.toFixed(3),
			});
		}
	}

	return failures;
}

function budgetIndicator(
	metric: string,
	value: number,
	budget: BudgetRule[],
): string {
	const rule = budget.find((r) => r.metric === metric);
	if (!rule) return "";
	if (value < 0) return "";
	return value <= rule.threshold ? " [PASS]" : " [FAIL]";
}

export async function handlePerf(
	page: Page,
	budget: BudgetRule[],
	options?: { json?: boolean },
): Promise<Response> {
	const jsonOutput = options?.json ?? false;

	try {
		const metrics = await page.evaluate(() => {
			const nav = performance.getEntriesByType("navigation")[0] as
				| PerformanceNavigationTiming
				| undefined;
			const paintEntries = performance.getEntriesByType("paint");
			const resources = performance.getEntriesByType(
				"resource",
			) as PerformanceResourceTiming[];

			const fcp =
				paintEntries.find((e) => e.name === "first-contentful-paint")
					?.startTime ?? -1;

			// These entries are observable but unavailable through getEntriesByType.
			const buffered = (type: string) => {
				if (!PerformanceObserver.supportedEntryTypes.includes(type)) return;
				const observer = new PerformanceObserver(() => {});
				observer.observe({ type, buffered: true });
				const entries = observer.takeRecords();
				observer.disconnect();
				return entries;
			};
			const lcp = buffered("largest-contentful-paint")?.at(-1)?.startTime ?? -1;
			const shifts = buffered("layout-shift") as
				| (PerformanceEntry & {
						hadRecentInput: boolean;
						value: number;
				  })[]
				| undefined;
			let cls = shifts ? 0 : -1;
			let session = 0;
			let first = 0;
			let last = 0;
			for (const { hadRecentInput, value, startTime } of shifts ?? []) {
				if (hadRecentInput) continue;
				if (session && startTime - last < 1000 && startTime - first < 5000)
					session += value;
				else {
					first = startTime;
					session = value;
				}
				last = startTime;
				cls = Math.max(cls, session);
			}
			const ttfb =
				nav && nav.responseStart > 0
					? nav.responseStart - nav.requestStart
					: -1;
			const domContentLoaded =
				nav && nav.domContentLoadedEventEnd > 0
					? nav.domContentLoadedEventEnd - nav.startTime
					: -1;
			const load =
				nav && nav.loadEventEnd > 0 ? nav.loadEventEnd - nav.startTime : -1;

			let transferSize = 0;
			for (const r of resources) {
				transferSize += r.transferSize || 0;
			}

			return {
				ttfb,
				fcp,
				lcp,
				cls,
				domContentLoaded,
				load,
				resourceCount: resources.length,
				transferSize,
			};
		});

		const failures = checkBudget(metrics, budget);
		const report = jsonOutput
			? jsonResponse({
					metrics,
					...(budget.length > 0 && {
						budget: { rules: budget, failures, pass: failures.length === 0 },
					}),
				})
			: { ok: true as const, data: formatPerfResults(metrics, budget) };
		return failures.length
			? {
					ok: false,
					code: "PERF_BUDGET_FAILED",
					error: t("commands.perf.performanceBudgetFailed", {
						failures: failures.map(({ metric }) => metric).join(", "),
					}),
					report,
				}
			: report;
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return {
			ok: false,
			error: t("commands.perf.performanceMeasurementFailed", { message }),
		};
	}
}
