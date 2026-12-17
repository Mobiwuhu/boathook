import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { t } from "@boathook/i18n";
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
import {
	flowVariableAssignment,
	missingFlowVariables,
	parseAssignments,
} from "../flows/variables.ts";
import { formatFlowWebhookPayload, sendWebhook } from "../flows/webhook.ts";
import { commandText, jsonResponse, type Response } from "../ipc/result.ts";

const assignment = z
	.string()
	.regex(/^[^=]+=.*$/s, { error: () => t("commands.flow.expectedKeyValue") });
export const flowArguments = z.object({
	target: z.string().min(1),
});
export const flowOptions = z
	.object({
		var: z.array(flowVariableAssignment).optional(),
		continueOnError: z.boolean().optional(),
		reporter: z.string().min(1).optional(),
		junitProperty: z.array(assignment).optional(),
		dryRun: z.boolean().optional(),
		stream: z.boolean().optional(),

		webhook: z.string().url().optional(),
	})
	.refine(
		({ junitProperty, reporter }) =>
			!junitProperty?.length || reporter === "junit",
		{ error: () => t("commands.flow.junitPropertyRequiresReporterJunit") },
	)
	.refine(({ stream, reporter }) => !stream || !reporter, {
		error: () => t("commands.flow.chooseStreamOrReporter"),
	});

type FlowArguments = z.infer<typeof flowArguments>;
type FlowOptions = z.infer<typeof flowOptions>;

const FLOW_INIT_USAGE = () =>
	t("commands.flow.usageSessionNameFlowInitTemplate", {
		value: formatFlowTemplateList(),
	});

export function initFlowFromTemplate(
	templateName: string | undefined,
	flowName: string | undefined,
	force: boolean | undefined,
	projectDir: string | undefined,
): Response {
	if (!templateName) {
		return { ok: false, error: FLOW_INIT_USAGE() };
	}

	const template = getFlowTemplate(templateName);
	if (!template) {
		return {
			ok: false,
			error: t("commands.flow.unknownFlowTemplateAvailable", {
				templateName,
				value: getFlowTemplateNames().join(", "),
			}),
		};
	}

	const resolvedFlowName = flowName ?? templateName;
	if (!isValidFlowName(resolvedFlowName)) {
		return {
			ok: false,
			error: t("commands.flow.invalidFlowNameUseLettersNumbers", {
				resolvedFlowName,
			}),
		};
	}

	if (!projectDir) {
		return {
			ok: false,
			error: t("commands.flow.startSessionFromProjectDirectoryCreate"),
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
			error: t("commands.flow.alreadyExistsUseForceOverwriteGenerated", {
				displayPath,
			}),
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
			error: t("commands.flow.failedWriteFlowTemplate", {
				suffix: error instanceof Error ? error.message : String(error),
			}),
		};
	}

	return {
		ok: true,
		data: t("commands.flow.createdFromTemplate", { displayPath, templateName }),
	};
}

export function listFlows(
	projectDir?: string,
	json = false,
	shared = false,
): Response {
	const { flows, errors, sources } = loadFlowsFromDirectories(
		discoverFlowDirectories(shared ? undefined : projectDir),
	);
	if (json)
		return jsonResponse(
			Object.entries(flows).map(([name, flow]) => ({
				name,
				description: flow.description,
				path: sources.get(name)?.path,
				variables: flow.variables ?? [],
			})),
		);
	if (shared)
		return {
			ok: true,
			data:
				[...Object.keys(flows), ...errors].join("\n") ||
				t("commands.flow.noSharedFlows"),
		};
	const lines: string[] = [];
	for (const [name, flow] of Object.entries(flows)) {
		const description = flow.description
			? /* i18n-technical: Machine-readable syntax or value */ ` — ${flow.description}`
			: "";
		lines.push(
			t("commands.flow.nameAndFile", {
				name: name + description,
				file: sources.get(name)?.path,
			}),
		);
		if (flow.variables?.length)
			lines.push(
				t("commands.flow.variables", { variables: flow.variables.join(", ") }),
			);
	}
	if (errors.length)
		lines.push(
			t("commands.flow.flowFileWarnings"),
			...errors.map((error) => `  ${error}`),
		);
	return {
		ok: true,
		data: lines.join("\n") || t("commands.flow.noFlows"),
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
				t("commands.flow.invalidReporter") +
				reporter +
				t("commands.flow.validReporters") +
				getFlowReporterNames(reporters),
			exitCode: 2,
		};
	}
	const { flow, error } = resolveFlow(target, projectDir, cwd);
	if (!flow) return { ok: false, code: "INVALID_FLOW", error, exitCode: 2 };
	const flowName = isFlowPath(target) ? basename(target, ".json") : target;
	const vars = parseAssignments(options.var);
	const missing = missingFlowVariables(flow.variables, vars);
	if (missing.length)
		return {
			ok: false,
			code: "MISSING_FLOW_VARIABLE",
			error: t("commands.flow.missingVariablesFlow", {
				flowName,
				missing: missing.join(", "),
			}),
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
		error: failed?.error ?? t("commands.flow.aborted"),
		exitCode: failedResponse?.ok === false ? (failedResponse.exitCode ?? 1) : 3,
		report: output,
		...evidence,
	};
}
