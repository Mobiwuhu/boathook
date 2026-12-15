import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { z } from "incur";
import type { CustomReporterRegistry } from "../flows/custom-reporter.ts";
import {
	discoverFlowDirectories,
	isFlowPath,
	isValidFlowName,
	loadFlowsFromDirectories,
	resolveFlow,
} from "../flows/loader.ts";
import {
	formatFlowJson,
	formatFlowReporter,
	getFlowReporterNames,
	isKnownFlowReporter,
} from "../flows/reporters.ts";
import {
	dryRunFlow,
	type FlowRuntime,
	formatFlowReport,
	runFlow,
} from "../flows/runner.ts";
import {
	formatFlowTemplateList,
	getFlowTemplate,
	getFlowTemplateNames,
} from "../flows/templates.ts";
import { formatFlowWebhookPayload, sendWebhook } from "../flows/webhook.ts";
import { commandText, jsonResponse, type Response } from "../ipc/result.ts";

const assignment = z.string().regex(/^[^=]+=.*$/s, "Expected key=value.");
export const flowArguments = z.object({
	target: z.string().min(1),
});
export const flowOptions = z.object({
	var: z.array(assignment).optional(),
	continueOnError: z.boolean().optional(),
	reporter: z.string().min(1).optional(),
	junitProperty: z.array(assignment).optional(),
	dryRun: z.boolean().optional(),
	stream: z.boolean().optional(),

	webhook: z.string().url().optional(),
});

type FlowArguments = z.infer<typeof flowArguments>;
type FlowOptions = z.infer<typeof flowOptions>;

function parseAssignments(values: string[] = []): Record<string, string> {
	return Object.fromEntries(
		values.map((value) => {
			const equals = value.indexOf("=");
			return [value.slice(0, equals), value.slice(equals + 1)];
		}),
	);
}

const FLOW_INIT_USAGE = `Usage: boathook --session NAME flow init <template> [name] [--force]

Available templates:
${formatFlowTemplateList()}`;

export function initFlowFromTemplate(
	templateName: string | undefined,
	flowName: string | undefined,
	force: boolean | undefined,
	projectDir: string | undefined,
): Response {
	if (!templateName) {
		return { ok: false, error: FLOW_INIT_USAGE };
	}

	const template = getFlowTemplate(templateName);
	if (!template) {
		return {
			ok: false,
			error: `Unknown flow template '${templateName}'. Available: ${getFlowTemplateNames().join(", ")}.`,
		};
	}

	const resolvedFlowName = flowName ?? templateName;
	if (!isValidFlowName(resolvedFlowName)) {
		return {
			ok: false,
			error: `Invalid flow name '${resolvedFlowName}'. Use letters, numbers, dots, underscores, or hyphens.`,
		};
	}

	if (!projectDir) {
		return {
			ok: false,
			error: "Start the session from the project directory to create a flow.",
		};
	}

	const configDir = projectDir;
	const flowsDir = join(configDir, "flows");
	const outputPath = join(flowsDir, `${resolvedFlowName}.json`);
	const displayPath =
		relative(configDir, outputPath) || `${resolvedFlowName}.json`;

	if (existsSync(outputPath) && !force) {
		return {
			ok: false,
			error: `${displayPath} already exists. Use --force to overwrite the generated flow.`,
		};
	}

	try {
		mkdirSync(flowsDir, { recursive: true });
		writeFileSync(outputPath, `${JSON.stringify(template.flow, null, 2)}\n`, {
			encoding: "utf-8",
			flag: force ? "w" : "wx",
		});
	} catch (error) {
		return {
			ok: false,
			error: `Failed to write flow template: ${error instanceof Error ? error.message : String(error)}`,
		};
	}

	return {
		ok: true,
		data: `Created ${displayPath} from template ${templateName}.`,
	};
}

export function listFlows(
	projectDir?: string,
	json = false,
	shared = false,
): Response {
	const { flows, errors, sources, captured } = loadFlowsFromDirectories(
		discoverFlowDirectories(shared ? undefined : projectDir),
	);
	const inventory = [
		...Object.entries(flows).map(([name, flow]) => ({
			name,
			description: flow.description,
			path: sources.get(name)?.path,
			source: sources.get(name)?.directory === "local" ? "project" : "global",
			type: "page-command",
			executable: true,
			variables: flow.variables ?? [],
		})),
		...Array.from(captured, ([name, entry]) => ({
			name,
			description: entry.description,
			path: entry.path,
			source: entry.directory === "local" ? "project" : "global",
			type: "captured-request",
			executable: false,
			variables: [],
		})),
	];
	if (json) return jsonResponse(inventory);
	const lines = inventory.flatMap((entry) => {
		const description = entry.description ? ` — ${entry.description}` : "";
		const status = entry.executable ? "executable" : "unsupported";
		return [
			`${entry.name + description}  [${entry.type}, ${entry.source}, ${status}]  [file: ${entry.path}]`,
			...(entry.variables.length
				? [`  Variables: ${entry.variables.join(", ")}`]
				: []),
		];
	});
	if (errors.length)
		lines.push("Flow file warnings:", ...errors.map((error) => `  ${error}`));
	return {
		ok: true,
		data:
			lines.join("\n") ||
			(shared
				? "No shared flows installed."
				: "No flows found. Use 'boathook flow init' to create one."),
	};
}

export async function handleFlow(
	{ target }: FlowArguments,
	options: FlowOptions,
	runtime: FlowRuntime,
	{
		projectDir,
		cwd,
		json,
		reporters,
	}: {
		projectDir?: string;
		cwd?: string;
		json?: boolean;
		reporters?: CustomReporterRegistry;
	},
): Promise<Response> {
	const { continueOnError, dryRun, junitProperty, reporter, stream, webhook } =
		options;
	if (reporter && !isKnownFlowReporter(reporter, reporters)) {
		return {
			ok: false,
			code: "INVALID_ARGUMENTS",
			error:
				"Invalid reporter '" +
				reporter +
				"'. Valid reporters: " +
				getFlowReporterNames(reporters),
			exitCode: 2,
		};
	}
	if (junitProperty && reporter !== "junit")
		return {
			ok: false,
			code: "INVALID_ARGUMENTS",
			error: "--junit-property requires --reporter junit.",
			exitCode: 2,
		};
	if (stream && reporter)
		return {
			ok: false,
			code: "INVALID_ARGUMENTS",
			error: "Choose --stream or --reporter.",
			exitCode: 2,
		};

	const loaded = resolveFlow(target, projectDir, cwd);
	if (!loaded.flow)
		return {
			ok: false,
			code: loaded.captured ? "UNSUPPORTED_FLOW_TYPE" : "INVALID_FLOW",
			error: loaded.error,
			exitCode: 2,
		};
	const { flow } = loaded;
	const flowName = isFlowPath(target) ? basename(target, ".json") : target;
	const vars = parseAssignments(options.var);
	const missing =
		flow.variables?.filter((variable) => !Object.hasOwn(vars, variable)) ?? [];
	if (missing.length)
		return {
			ok: false,
			code: "MISSING_FLOW_VARIABLE",
			error: `Missing variables for flow '${flowName}': ${missing.join(", ")}`,
			exitCode: 2,
		};
	if (dryRun) return { ok: true, data: dryRunFlow(flow, vars) };

	const start = performance.now();
	const { results, completed } = await runFlow(flow, vars, runtime, {
		continueOnError,
	});
	const attachments = results.flatMap(({ attachments }) => attachments ?? []);
	const evidence = attachments.length ? { attachments } : {};
	const durationMs = Math.round(performance.now() - start);
	const failed = results.findLast(({ passed }) => !passed);
	const failedResponse = failed?.response;
	if (webhook && !runtime.signal?.aborted)
		void sendWebhook(
			webhook,
			formatFlowWebhookPayload(flowName, results, durationMs),
		);

	const rendered = reporter
		? formatFlowReporter(flowName, results, durationMs, reporter, reporters, {
				suiteProperties: parseAssignments(junitProperty),
			})
		: stream
			? {
					ok: true as const,
					data: results.map((result) => JSON.stringify(result)).join("\n"),
				}
			: undefined;
	const output =
		json || reporter === "json"
			? jsonResponse({
					...formatFlowJson(flowName, results, durationMs),
					stoppedEarly: !completed,
					...(rendered &&
						reporter !== "json" && {
							report:
								rendered.format === "json"
									? rendered.data
									: commandText(rendered),
						}),
				})
			: (rendered ?? {
					ok: true as const,
					data: formatFlowReport(flowName, results),
				});

	if (completed && !failed) return { ...output, ...evidence };
	return {
		ok: false,
		code:
			failedResponse?.ok === false &&
			failedResponse.code?.startsWith("COMMAND_")
				? failedResponse.code
				: "FLOW_FAILED",
		error: failedResponse?.content
			? "Flow step failed. Read the step report for its diagnostic."
			: (failed?.error ?? "流程已中止。请先检查会话状态。"),
		exitCode: failedResponse?.ok === false ? (failedResponse.exitCode ?? 1) : 3,
		report: output,
		...evidence,
	};
}
