import type { StepResult as ReporterStep } from "@boathook/plugin-sdk";
import { isCommandError } from "@boathook/plugin-sdk";
import { compileSafePattern } from "@boathook/plugin-sdk/utilities";
import type { Page } from "playwright";
import type {
	FlowCommand,
	FlowCondition,
	FlowConfig,
	FlowStep,
} from "../config/schema.ts";
import { commandText, type Response } from "../ipc/result.ts";
import { interpolateVars } from "./variables.ts";

export type StepResult = ReporterStep & { response?: Response };

export type FlowRuntime = {
	page: () => Promise<Page>;
	execute: (step: FlowCommand) => Promise<Response>;
	signal?: AbortSignal;
};

function interpolateStep<T>(step: T, vars: Record<string, string>): T {
	function visit(value: unknown): unknown {
		if (typeof value === "string") return interpolateVars(value, vars);
		if (Array.isArray(value)) return value.map(visit);
		if (value !== null && typeof value === "object")
			return Object.fromEntries(
				Object.entries(value).map(([key, entry]) => [key, visit(entry)]),
			);
		return value;
	}
	return visit(step) as T;
}

function stepDescription(step: FlowStep): string {
	if ("cmd" in step) {
		return step.cmd === "plugin" && step.args?.[0]
			? `plugin ${step.args[0]}`
			: step.cmd;
	}
	const [kind, condition] =
		"if" in step ? ["if", step.if.condition] : ["while", step.while.condition];
	const [name, value] = Object.entries(condition)[0] ?? [];
	return [kind, name, value].join(" ");
}

async function evaluateFlowCondition(
	page: Page,
	condition: FlowCondition,
): Promise<boolean> {
	if ("urlContains" in condition) {
		return page.url().includes(condition.urlContains);
	}
	if ("urlPattern" in condition) {
		return compileSafePattern(condition.urlPattern).test(page.url());
	}
	if ("elementVisible" in condition) {
		try {
			const visible = await page
				.locator(condition.elementVisible)
				.first()
				.isVisible();
			return visible;
		} catch {
			return false;
		}
	}
	if ("elementNotVisible" in condition) {
		try {
			const visible = await page
				.locator(condition.elementNotVisible)
				.first()
				.isVisible();
			return !visible;
		} catch {
			return true;
		}
	}
	if ("textVisible" in condition) {
		try {
			const bodyText = await page.innerText("body");
			return bodyText.includes(condition.textVisible);
		} catch {
			return false;
		}
	}
	return false;
}

export function dryRunFlow(
	flow: FlowConfig,
	vars: Record<string, string>,
): string {
	const lines = [`Dry run: ${flow.steps.length} steps`, ""];
	function preview(steps: FlowStep[], indent: string) {
		for (const step of steps) {
			const description =
				"cmd" in step
					? [
							step.cmd,
							...(step.args?.map((arg) =>
								JSON.stringify(interpolateVars(arg, vars)),
							) ?? []),
						].join(" ")
					: interpolateVars(stepDescription(step), vars);
			lines.push(indent + description);
			if ("if" in step) {
				preview(step.if.then, `${indent}  `);
				if (step.if.else) {
					lines.push(`${indent}else`);
					preview(step.if.else, `${indent}  `);
				}
			} else if ("while" in step) preview(step.while.steps, `${indent}  `);
		}
	}
	preview(flow.steps, "  ");
	return lines.join("\n");
}

export async function runFlow(
	flow: FlowConfig,
	vars: Record<string, string>,
	runtime: FlowRuntime,
	{ continueOnError = false }: { continueOnError?: boolean } = {},
) {
	const results: StepResult[] = [];
	const screenshots: string[] = [];

	async function shouldRun(condition: FlowCondition) {
		runtime.signal?.throwIfAborted();
		return evaluateFlowCondition(
			await runtime.page(),
			interpolateStep(condition, vars),
		);
	}

	async function perform(step: FlowStep): Promise<boolean> {
		if ("if" in step) {
			const branch = (await shouldRun(step.if.condition))
				? step.if.then
				: step.if.else;
			return branch ? runSteps(branch) : true;
		}
		if ("while" in step) {
			for (let i = 0; i < (step.while.maxIterations ?? 10); i++) {
				if (!(await shouldRun(step.while.condition))) break;
				if (!(await runSteps(step.while.steps))) return false;
			}
			return true;
		}
		const response = await runtime.execute(step);
		const screenshotPath =
			response.ok && step.cmd === "screenshot" && response.format !== "json"
				? response.data.split("\n").find((line) => line.startsWith("/"))
				: undefined;
		if (screenshotPath) screenshots.push(screenshotPath);
		results.push({
			stepNum: results.length + 1,
			description: stepDescription(step),
			passed: response.ok,
			response,
			...(screenshotPath && { screenshotPath }),
			...(!response.ok && { error: response.error }),
		});
		return (
			response.ok ||
			(continueOnError &&
				response.code !== "COMMAND_OUTCOME_UNKNOWN" &&
				response.code !== "COMMAND_NOT_STARTED")
		);
	}

	async function runSteps(steps: FlowStep[]): Promise<boolean> {
		for (const raw of steps) {
			if (runtime.signal?.aborted) return false;
			const step = "cmd" in raw ? interpolateStep(raw, vars) : raw;
			try {
				if (!(await perform(step))) return false;
			} catch (error) {
				const response = {
					ok: false as const,
					error: error instanceof Error ? error.message : String(error),
					...(isCommandError(error) && {
						code: error.code,
						exitCode: error.exitCode,
					}),
				};
				results.push({
					stepNum: results.length + 1,
					description: stepDescription(step),
					passed: false,
					error: response.error,
					response,
				});
				if (
					!continueOnError ||
					runtime.signal?.aborted ||
					response.code === "COMMAND_OUTCOME_UNKNOWN" ||
					response.code === "COMMAND_NOT_STARTED"
				)
					return false;
			}
		}
		return !runtime.signal?.aborted;
	}

	const completed = await runSteps(flow.steps);
	return { results, screenshots, completed };
}

export function formatFlowReport(
	flowName: string,
	results: StepResult[],
	totalSteps: number,
	screenshots: string[],
): string {
	const completed = results.filter((r) => r.passed).length;
	const lines: string[] = [];

	lines.push(`Flow: ${flowName} (${completed}/${totalSteps} steps completed)`);
	lines.push("");

	for (const result of results) {
		const mark = result.passed ? "✓" : "✗";
		lines.push(`  ${mark} Step ${result.stepNum}: ${result.description}`);
		if (result.response?.ok) {
			const output = commandText(result.response);
			if (output)
				lines.push(...output.split("\n").map((line) => `    ${line}`));
		} else if (result.screenshotPath) {
			lines.push(`    → ${result.screenshotPath}`);
		}
		if (!result.passed && result.error) {
			lines.push(`    → ${result.error}`);
		}
	}

	if (screenshots.length > 0) {
		lines.push("");
		lines.push("Screenshots:");
		for (const path of screenshots) {
			const stepResult = results.find((r) => r.screenshotPath === path);
			if (stepResult) {
				lines.push(`  Step ${stepResult.stepNum}: ${path}`);
			}
		}
	} else {
		lines.push("");
		lines.push("Screenshots:");
		lines.push("  (none taken)");
	}

	return lines.join("\n");
}
