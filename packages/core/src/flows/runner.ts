import type { StepResult as ReporterStep } from "@boathook/plugin-sdk";
import { isCommandError } from "@boathook/plugin-sdk";
import { compileSafePattern } from "@boathook/plugin-sdk/utilities";
import type { Frame, Page } from "playwright";
import type {
	FlowCommand,
	FlowCondition,
	FlowConfig,
	FlowStep,
} from "../config/schema.ts";
import { commandText, markContentText, type Response } from "../ipc/result.ts";
import { interpolateVars } from "./variables.ts";

export type StepResult = ReporterStep & { response?: Response };

type DeferredCommand = {
	description: string;
	resolve: () => FlowCommand;
};
type RunnableStep = FlowStep | DeferredCommand;

export type FlowRuntime = {
	usePage: <T>(read: (page: Page | Frame) => Promise<T>) => Promise<T>;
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

function stepDescription(step: RunnableStep): string {
	if ("resolve" in step) return step.description;
	if ("command" in step) return step.command;
	const [kind, condition] =
		"if" in step ? ["if", step.if.condition] : ["while", step.while.condition];
	const [name, value] = Object.entries(condition)[0] ?? [];
	return [kind, name, value].join(" ");
}

async function evaluateFlowCondition(
	page: Page | Frame,
	condition: FlowCondition,
): Promise<boolean> {
	if ("urlContains" in condition) {
		return page.url().includes(condition.urlContains);
	}
	if ("urlPattern" in condition) {
		return compileSafePattern(condition.urlPattern).test(page.url());
	}
	if ("textVisible" in condition)
		return (await page.innerText("body")).includes(condition.textVisible);
	// A bad selector or a detached frame is an execution error, including for
	// negative conditions. Only a successful query can select a Flow branch.
	if ("elementVisible" in condition)
		return page.locator(condition.elementVisible).first().isVisible();
	if ("elementNotVisible" in condition)
		return !(await page
			.locator(condition.elementNotVisible)
			.first()
			.isVisible());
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
				"command" in step
					? [
							step.command,
							step.input && JSON.stringify(interpolateStep(step.input, vars)),
						]
							.filter(Boolean)
							.join(" ")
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
	flow: { steps: RunnableStep[] },
	vars: Record<string, string>,
	runtime: FlowRuntime,
	{ continueOnError = false }: { continueOnError?: boolean } = {},
) {
	const results: (StepResult & { response: Response })[] = [];

	async function shouldRun(condition: FlowCondition) {
		runtime.signal?.throwIfAborted();
		return runtime.usePage((page) =>
			evaluateFlowCondition(page, interpolateStep(condition, vars)),
		);
	}

	async function perform(step: RunnableStep): Promise<boolean> {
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
		const { attachments, ...response } = await runtime.execute(
			"resolve" in step ? step.resolve() : step,
		);
		results.push({
			stepNum: results.length + 1,
			description: stepDescription(step),
			passed: response.ok,
			response,
			...(attachments?.length && { attachments }),
			...(!response.ok && { error: response.error }),
		});
		return (
			response.ok ||
			(continueOnError &&
				response.code !== "COMMAND_OUTCOME_UNKNOWN" &&
				response.code !== "COMMAND_NOT_STARTED")
		);
	}

	async function runSteps(steps: RunnableStep[]): Promise<boolean> {
		for (const raw of steps) {
			if (runtime.signal?.aborted) return false;
			const step = "command" in raw ? interpolateStep(raw, vars) : raw;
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
	return { results, completed };
}

export function formatFlowReport(
	flowName: string,
	results: StepResult[],
): string {
	const completed = results.filter((r) => r.passed).length;
	const lines: string[] = [];

	lines.push(
		`Flow: ${flowName} (${completed}/${results.length} steps completed)`,
	);
	lines.push("");

	for (const result of results) {
		const mark = result.passed ? "✓" : "✗";
		lines.push(`  ${mark} Step ${result.stepNum}: ${result.description}`);
		if (result.response?.ok) {
			const response = result.response;
			const output = response.content
				? markContentText(commandText(response), response.content)
				: commandText(response);
			if (output)
				lines.push(...output.split("\n").map((line) => `    ${line}`));
		}
		if (!result.passed && result.error) {
			const content = result.response?.content;
			if (content)
				lines.push(
					...markContentText(result.error, content)
						.split("\n")
						.map((line) => `    ${line}`),
				);
			else lines.push(`    → ${result.error}`);
		}
		for (const { name, path } of result.attachments ?? []) {
			lines.push(`    ${name}: ${path}`);
		}
	}

	return lines.join("\n");
}
