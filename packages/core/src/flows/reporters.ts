import {
	type CommandSuccess,
	jsonResponse,
	markContentText,
} from "../ipc/result.ts";
import type { CustomReporterRegistry } from "./custom-reporter.ts";
import type { StepResult } from "./runner.ts";

function flowDiagnostic(result: StepResult) {
	const content = result.response?.content;
	return result.error && content
		? markContentText(result.error, content)
		: result.error;
}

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
	junit: "JUnit XML",
	json: "structured JSON",
	markdown: "human-readable Markdown",
	tap: "TAP 13",
	allure: "Allure-compatible JSON",
	html: "interactive HTML report",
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

export function parseJUnitProperties(args: string[]): {
	suiteProperties?: Record<string, string>;
	error?: string;
} {
	const suiteProperties: Record<string, string> = {};

	for (let i = 0; i < args.length; i++) {
		if (args[i] !== "--junit-property") {
			continue;
		}

		const next = args[i + 1];
		if (!next || next.startsWith("--")) {
			return {
				error: "Missing value for --junit-property. Expected key=value.",
			};
		}

		const separatorIndex = next.indexOf("=");
		if (separatorIndex <= 0) {
			return {
				error: "Invalid value for --junit-property. Expected key=value.",
			};
		}

		suiteProperties[next.slice(0, separatorIndex)] = next.slice(
			separatorIndex + 1,
		);
		i++;
	}

	return Object.keys(suiteProperties).length > 0 ? { suiteProperties } : {};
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
		'<?xml version="1.0" encoding="UTF-8"?>',
		`<testsuites>`,
		`  <testsuite name="${escapeXml(flowName)}" tests="${tests}" failures="${failures}" time="${durationSec}">`,
	];

	if (
		options?.suiteProperties &&
		Object.keys(options.suiteProperties).length > 0
	) {
		lines.push("    <properties>");
		for (const [key, value] of Object.entries(options.suiteProperties)) {
			lines.push(
				`      <property name="${escapeXml(key)}" value="${escapeXml(value)}"/>`,
			);
		}
		lines.push("    </properties>");
	}

	for (const result of results) {
		const testName = `Step ${result.stepNum}: ${escapeXml(result.description)}`;
		lines.push(
			`    <testcase name="${testName}" classname="${escapeXml(flowName)}">`,
		);
		const diagnostic = flowDiagnostic(result);
		if (!result.passed && diagnostic) {
			lines.push(
				`      <failure message="${escapeXml(diagnostic)}">${escapeXml(diagnostic)}</failure>`,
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

export type HealthcheckPageResult = {
	name: string;
	url: string;
	passed: boolean;
	error?: string;
	assertionResults: { label: string; passed: boolean; reason?: string }[];
	consoleErrors: { text: string }[];
	consoleWarnings: { text: string }[];
};

// --- JSON reporters ---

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
			...(r.error
				? {
						error: r.response?.content
							? "Page-derived diagnostic. See response.error."
							: r.error,
					}
				: {}),
			...(r.response && { response: r.response }),
			...(r.attachments?.length && { attachments: r.attachments }),
		})),
		timestamp: new Date().toISOString(),
	};
}

/**
 * Format healthcheck results as structured JSON.
 */
export function formatHealthcheckJson(
	results: HealthcheckPageResult[],
	durationMs: number,
) {
	const passed = results.filter((r) => r.passed).length;
	const failed = results.filter((r) => !r.passed).length;

	return {
		status: failed > 0 ? "failed" : "passed",
		summary: { total: results.length, passed, failed },
		duration_ms: durationMs,
		pages: results.map((r) => ({
			name: r.name,
			url: r.url,
			passed: r.passed,
			...(r.error ? { error: r.error } : {}),
			assertions: r.assertionResults.map((a) => ({
				label: a.label,
				passed: a.passed,
				...(a.reason ? { reason: a.reason } : {}),
			})),
			console_errors: r.consoleErrors.map((e) => e.text),
			console_warnings: r.consoleWarnings.map((e) => e.text),
		})),
		timestamp: new Date().toISOString(),
	};
}

// --- Markdown reporters ---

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

	lines.push(`# Flow: ${flowName}`);
	lines.push("");
	lines.push(
		`**${passed} passed / ${failed} failed (${results.length} total)** in ${durationSec}s`,
	);
	lines.push("");

	if (results.length > 0) {
		lines.push("## Steps");
		lines.push("");
		for (const r of results) {
			const mark = r.passed ? "✓" : "✗";
			lines.push(`- ${mark} **Step ${r.stepNum}:** ${r.description}`);
			if (r.error) {
				lines.push(`  - Error: ${r.error}`);
			}
			for (const { name, path } of r.attachments ?? []) {
				lines.push(`  - ${name}: ${path}`);
			}
		}
	}

	return lines.join("\n");
}

/**
 * Format healthcheck results as Markdown.
 */
export function formatHealthcheckMarkdown(
	results: HealthcheckPageResult[],
	durationMs: number,
): string {
	const passed = results.filter((r) => r.passed).length;
	const failed = results.length - passed;
	const durationSec = (durationMs / 1000).toFixed(2);
	const lines: string[] = [];

	lines.push("# Healthcheck");
	lines.push("");
	lines.push(
		`**${passed} passed / ${failed} failed (${results.length} total)** in ${durationSec}s`,
	);
	lines.push("");

	if (results.length > 0) {
		lines.push("## Pages");
		lines.push("");
		for (const r of results) {
			const mark = r.passed ? "✓" : "✗";
			lines.push(`### ${mark} ${r.name}`);
			lines.push("");
			lines.push(`URL: ${r.url}`);
			if (r.error) {
				lines.push(`\nError: ${r.error}`);
			}
			if (r.assertionResults.length > 0) {
				lines.push("\nAssertions:");
				for (const a of r.assertionResults) {
					const aMark = a.passed ? "✓" : "✗";
					const reason = a.reason ? ` — ${a.reason}` : "";
					lines.push(`- ${aMark} ${a.label}${reason}`);
				}
			}
			if (r.consoleErrors.length > 0) {
				lines.push("\nConsole errors:");
				for (const e of r.consoleErrors) {
					lines.push(`- ${e.text}`);
				}
			}
			if (r.consoleWarnings.length > 0) {
				lines.push("\nConsole warnings:");
				for (const e of r.consoleWarnings) {
					lines.push(`- ${e.text}`);
				}
			}
			lines.push("");
		}
	}

	return lines.join("\n");
}

/**
 * Format healthcheck results as JUnit XML.
 */
export function formatHealthcheckJUnit(
	results: HealthcheckPageResult[],
	durationMs: number,
	options?: JUnitReporterOptions,
): string {
	const failures = results.filter((r) => !r.passed).length;
	const tests = results.length;
	const durationSec = (durationMs / 1000).toFixed(3);

	const lines: string[] = [
		'<?xml version="1.0" encoding="UTF-8"?>',
		`<testsuites>`,
		`  <testsuite name="healthcheck" tests="${tests}" failures="${failures}" time="${durationSec}">`,
	];

	if (
		options?.suiteProperties &&
		Object.keys(options.suiteProperties).length > 0
	) {
		lines.push("    <properties>");
		for (const [key, value] of Object.entries(options.suiteProperties)) {
			lines.push(
				`      <property name="${escapeXml(key)}" value="${escapeXml(value)}"/>`,
			);
		}
		lines.push("    </properties>");
	}

	for (const result of results) {
		const testName = escapeXml(result.name);
		lines.push(`    <testcase name="${testName}" classname="healthcheck">`);

		if (!result.passed) {
			const failureMessages: string[] = [];
			if (result.error) {
				failureMessages.push(result.error);
			}
			for (const ar of result.assertionResults) {
				if (!ar.passed && ar.reason) {
					failureMessages.push(`${ar.label}: ${ar.reason}`);
				}
			}
			if (result.consoleErrors.length > 0) {
				failureMessages.push(
					`Console errors: ${result.consoleErrors.map((e) => e.text).join("; ")}`,
				);
			}
			if (result.consoleWarnings.length > 0) {
				failureMessages.push(
					`Console warnings: ${result.consoleWarnings.map((e) => e.text).join("; ")}`,
				);
			}
			const message = failureMessages.join("; ");
			lines.push(
				`      <failure message="${escapeXml(message)}">${escapeXml(message)}</failure>`,
			);
		}

		if (result.consoleWarnings.length > 0 && result.passed) {
			const warningText = result.consoleWarnings.map((e) => e.text).join("\n");
			lines.push(
				`      <system-out>${escapeXml(`Console warnings:\n${warningText}`)}</system-out>`,
			);
		}

		lines.push("    </testcase>");
	}

	lines.push("  </testsuite>");
	lines.push("</testsuites>");

	return lines.join("\n");
}

export function formatFlowTap(flowName: string, results: StepResult[]): string {
	const lines = [
		"TAP version 13",
		`# Flow: ${flowName}`,
		`1..${results.length}`,
	];
	for (const [index, result] of results.entries()) {
		const status = result.passed ? "ok" : "not ok";
		lines.push(
			`${status} ${index + 1} - Step ${result.stepNum}: ${result.description}`,
		);
		if (result.error || result.attachments?.length) {
			lines.push(`  ---`);
			if (result.error)
				lines.push(`  message: ${JSON.stringify(flowDiagnostic(result))}`);
			if (result.attachments?.length)
				lines.push(`  attachments: ${JSON.stringify(result.attachments)}`);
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
			name: `Step ${result.stepNum}: ${result.description}`,
			status: result.passed ? "passed" : "failed",
			...(result.error
				? { statusDetails: { message: flowDiagnostic(result) } }
				: {}),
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
			return `<tr data-step="${result.stepNum}" data-status="${status}"><td>${result.stepNum}</td><td>${escapeHtml(result.description)}</td><td>${status}</td><td>${escapeHtml(flowDiagnostic(result) ?? "")}</td><td>${attachments}</td></tr>`;
		})
		.join("");
	const escapedFlowName = escapeHtml(flowName);

	return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>boathook report: ${escapedFlowName}</title></head>
<body>
  <h1>Flow report: ${escapedFlowName}</h1>
  <p>Duration: ${durationMs}ms</p>
  <label for="flow-search">Filter</label>
  <input id="flow-search" type="search" placeholder="Search steps" />
  <table>
    <thead><tr><th>Step</th><th>Description</th><th>Status</th><th>Error</th><th>Attachments</th></tr></thead>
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

	throw new Error(`Unknown reporter '${reporter}'.`);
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
