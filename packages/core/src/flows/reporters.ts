import { t } from "@boathook/i18n";
import { type CommandSuccess, jsonResponse } from "../ipc/result.ts";
import type { CustomReporterRegistry } from "./custom-reporter.ts";
import type { StepResult } from "./runner.ts";

/**
 * Escape XML special characters.
 */
function escapeXml(str: string): string {
	return str
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&apos;");
}

function escapeHtml(str: string): string {
	return str
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

export const FLOW_REPORTERS = [
	"junit",
	"json",
	"markdown",
	"tap",
	"allure",
	"html",
] as const;

export type FlowReporter = (typeof FLOW_REPORTERS)[number];

export type JUnitReporterOptions = {
	suiteProperties?: Record<string, string>;
};

const FLOW_REPORTER_DESCRIPTIONS: Record<FlowReporter, string> = {
	junit: t("flows.reporters.junitXml"),
	json: t("flows.reporters.structuredJson"),
	markdown: t("flows.reporters.humanReadableMarkdown"),
	tap: "TAP 13",
	allure: t("flows.reporters.allureCompatibleJson"),
	html: t("flows.reporters.interactiveHtmlReport"),
};

export const FLOW_REPORTER_NAMES = FLOW_REPORTERS.join(", ");

export const FLOW_REPORTER_HELP = FLOW_REPORTERS.map(
	(reporter) => `${reporter} (${FLOW_REPORTER_DESCRIPTIONS[reporter]})`,
).join(", ");

export function isFlowReporter(value: string): value is FlowReporter {
	return FLOW_REPORTERS.includes(value as FlowReporter);
}

export function getFlowReporterNames(
	customReporters?: CustomReporterRegistry,
): string {
	const customNames = customReporters?.list() ?? [];
	return [...FLOW_REPORTERS, ...customNames].join(", ");
}

export function isKnownFlowReporter(
	value: string,
	customReporters?: CustomReporterRegistry,
): boolean {
	return isFlowReporter(value) || customReporters?.has(value) === true;
}

/**
 * Format flow results as JUnit XML.
 */
export function formatFlowJUnit(
	flowName: string,
	results: StepResult[],
	durationMs: number,
	options?: JUnitReporterOptions,
): string {
	const failures = results.filter((r) => !r.passed).length;
	const tests = results.length;
	const durationSec = (durationMs / 1000).toFixed(3);

	const lines: string[] = [
		/* i18n-technical: Machine-readable syntax or value */ '<?xml version="1.0" encoding="UTF-8"?>',
		`<testsuites>`,
		t("flows.reporters.testsuiteNameTestsFailuresTime", {
			value: escapeXml(flowName),
			tests,
			failures,
			durationSec,
		}),
	];

	if (
		options?.suiteProperties &&
		Object.keys(options.suiteProperties).length > 0
	) {
		lines.push("    <properties>");
		for (const [key, value] of Object.entries(options.suiteProperties)) {
			lines.push(
				t("flows.reporters.propertyNameValue", {
					value: escapeXml(key),
					value2: escapeXml(value),
				}),
			);
		}
		lines.push("    </properties>");
	}

	for (const result of results) {
		const testName = `Step ${result.stepNum}: ${escapeXml(result.description)}`;
		lines.push(
			t("flows.reporters.testcaseNameClassname", {
				testName,
				value: escapeXml(flowName),
			}),
		);
		if (!result.passed && result.error) {
			lines.push(
				t("flows.reporters.failureMessageFailure", {
					value: escapeXml(result.error),
					value2: escapeXml(result.error),
				}),
			);
		}
		if (result.attachments?.length) {
			const references = result.attachments
				.map(({ path }) => `[[ATTACHMENT|${path}]]`)
				.join("\n");
			lines.push(`      <system-out>${escapeXml(references)}</system-out>`);
		}
		lines.push("    </testcase>");
	}

	lines.push("  </testsuite>");
	lines.push("</testsuites>");

	return lines.join("\n");
}

/**
 * Format flow results as structured JSON.
 */
export function formatFlowJson(
	flowName: string,
	results: StepResult[],
	durationMs: number,
) {
	const passed = results.filter((r) => r.passed).length;
	const failed = results.filter((r) => !r.passed).length;

	return {
		name: flowName,
		status: failed > 0 ? "failed" : "passed",
		summary: { total: results.length, passed, failed },
		duration_ms: durationMs,
		steps: results.map((r) => ({
			step: r.stepNum,
			description: r.description,
			passed: r.passed,
			...(r.error ? { error: r.error } : {}),
			...(r.response && { response: r.response }),
			...(r.attachments?.length && { attachments: r.attachments }),
		})),
		timestamp: new Date().toISOString(),
	};
}

/**
 * Format flow results as Markdown.
 */
export function formatFlowMarkdown(
	flowName: string,
	results: StepResult[],
	durationMs: number,
): string {
	const passed = results.filter((r) => r.passed).length;
	const failed = results.length - passed;
	const durationSec = (durationMs / 1000).toFixed(2);
	const lines: string[] = [];

	lines.push(t("flows.reporters.flowHeading", { flowName }));
	lines.push("");
	lines.push(
		t("flows.reporters.markdownSummary", {
			passed,
			failed,
			total: results.length,
			duration: durationSec,
		}),
	);
	lines.push("");

	if (results.length > 0) {
		lines.push(t("flows.reporters.markdownSteps"));
		lines.push("");
		for (const r of results) {
			const mark = r.passed ? "✓" : "✗";
			lines.push(
				t("flows.reporters.markdownStep", {
					mark,
					step: r.stepNum,
					description: r.description,
				}),
			);
			if (r.error) {
				lines.push(t("flows.reporters.markdownError", { error: r.error }));
			}
			for (const { name, path } of r.attachments ?? []) {
				lines.push(`  - ${name}: ${path}`);
			}
		}
	}

	return lines.join("\n");
}

export function formatFlowTap(flowName: string, results: StepResult[]): string {
	const lines = [
		/* i18n-technical: Machine-readable syntax or value */ "TAP version 13",
		t("flows.reporters.flowHeading", { flowName }),
		`1..${results.length}`,
	];
	for (const [index, result] of results.entries()) {
		const status = result.passed
			? "ok"
			: /* i18n-technical: Machine-readable syntax or value */ "not ok";
		lines.push(
			t("flows.reporters.tapStep", {
				status,
				index: index + 1,
				step: result.stepNum,
				description: result.description,
			}),
		);
		if (result.error || result.attachments?.length) {
			lines.push(`  ---`);
			if (result.error)
				lines.push(
					/* i18n-technical: TAP diagnostic field */ `  message: ${JSON.stringify(result.error)}`,
				);
			if (result.attachments?.length)
				lines.push(
					/* i18n-technical: TAP diagnostic field */ `  attachments: ${JSON.stringify(result.attachments)}`,
				);
			lines.push(`  ...`);
		}
	}
	return lines.join("\n");
}

export function formatFlowAllureJson(
	flowName: string,
	results: StepResult[],
	durationMs: number,
) {
	const failed = results.some((result) => !result.passed);
	return {
		name: flowName,
		status: failed ? "failed" : "passed",
		stage: "finished",
		duration: durationMs,
		steps: results.map((result) => ({
			name: t("flows.reporters.allureStepName", {
				stepNum: result.stepNum,
				description: result.description,
			}),
			status: result.passed ? "passed" : "failed",
			...(result.error ? { statusDetails: { message: result.error } } : {}),
			...(result.attachments?.length && {
				attachments: result.attachments.map(({ name, path, contentType }) => ({
					name,
					source: path,
					type: contentType,
				})),
			}),
		})),
	};
}

export function formatFlowHtml(
	flowName: string,
	results: StepResult[],
	durationMs: number,
): string {
	const rows = results
		.map((result) => {
			const status = result.passed ? "passed" : "failed";
			const attachments = (result.attachments ?? [])
				.map(({ name, path }) => escapeHtml(`${name}: ${path}`))
				.join("<br>");
			return t("flows.reporters.trDataStepDataStatusTd", {
				stepNum: result.stepNum,
				status,
				stepNum2: result.stepNum,
				value: escapeHtml(result.description),
				status2: status,
				value2: escapeHtml(result.error ?? ""),
				attachments,
			});
		})
		.join("");
	const escapedFlowName = escapeHtml(flowName);

	return /* i18n-technical: Report HTML and client script */ `<!doctype html>
<html lang="${t("flows.reporters.languageTag")}">
<head><meta charset="utf-8"><title>${t("flows.reporters.htmlTitle", { flow: escapedFlowName })}</title></head>
<body>
  <h1>${t("flows.reporters.htmlHeading", { flow: escapedFlowName })}</h1>
  <p>${t("flows.reporters.htmlDuration", { duration: durationMs })}</p>
  <label for="flow-search">${t("flows.reporters.htmlFilter")}</label>
  <input id="flow-search" type="search" placeholder="${t("flows.reporters.htmlSearch")}" />
  <table>
    <thead><tr><th>${t("flows.reporters.htmlStep")}</th><th>${t("flows.reporters.htmlDescription")}</th><th>${t("flows.reporters.htmlStatus")}</th><th>${t("flows.reporters.htmlError")}</th><th>${t("flows.reporters.htmlAttachments")}</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>
  <script>
    const search = document.getElementById("flow-search");
    const rows = Array.from(document.querySelectorAll("tbody tr"));
    search?.addEventListener("input", () => {
      const query = search.value.trim().toLowerCase();
      for (const row of rows) {
        const text = row.textContent?.toLowerCase() ?? "";
        row.hidden = query.length > 0 && !text.includes(query);
      }
    });
  </script>
</body>
</html>`;
}

export function formatFlowReporter(
	flowName: string,
	results: StepResult[],
	durationMs: number,
	reporter: string,
	customReporters?: CustomReporterRegistry,
	options?: JUnitReporterOptions,
): CommandSuccess {
	const text = (data: string): CommandSuccess => ({ ok: true, data });
	if (isFlowReporter(reporter)) {
		switch (reporter) {
			case "junit":
				return text(formatFlowJUnit(flowName, results, durationMs, options));
			case "json":
				return jsonResponse(formatFlowJson(flowName, results, durationMs));
			case "markdown":
				return text(formatFlowMarkdown(flowName, results, durationMs));
			case "tap":
				return text(formatFlowTap(flowName, results));
			case "allure":
				return jsonResponse(
					formatFlowAllureJson(flowName, results, durationMs),
				);
			case "html":
				return text(formatFlowHtml(flowName, results, durationMs));
		}

		const exhaustive: never = reporter;
		return exhaustive;
	}

	const customReporter = customReporters?.get(reporter);
	if (customReporter) {
		return text(
			customReporter.render({
				flowName,
				results,
				durationMs,
			}),
		);
	}

	throw new Error(t("flows.reporters.unknownReporter", { reporter }));
}

export function computeFlakySteps(
	history: Record<number, boolean[]>,
): number[] {
	const flaky: number[] = [];
	for (const [step, outcomes] of Object.entries(history)) {
		if (outcomes.length < 3) continue;
		const passRate = outcomes.filter(Boolean).length / outcomes.length;
		if (passRate >= 0.6 && passRate < 1) {
			flaky.push(Number(step));
		}
	}
	return flaky.sort((a, b) => a - b);
}
