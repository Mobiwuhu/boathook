import { t } from "@boathook/i18n";
import { z } from "incur";
import type { CommandConfig } from "../config/schema.ts";
import type { CustomReporterRegistry } from "../flows/custom-reporter.ts";
import { resolveFlow } from "../flows/loader.ts";
import {
	formatFlowReporter,
	getFlowReporterNames,
	isKnownFlowReporter,
} from "../flows/reporters.ts";
import { type FlowRuntime, runFlow, type StepResult } from "../flows/runner.ts";
import {
	flowVariableAssignment,
	missingFlowVariables,
	parseAssignments,
} from "../flows/variables.ts";
import type { Response } from "../ipc/protocol.ts";
import { commandText } from "../ipc/result.ts";
import { configuredLoginError } from "./login.ts";

export const testMatrixOptions = z
	.object({
		roles: z
			.string()
			.transform((input) => input.split(",").map((role) => role.trim()))
			.pipe(
				z.array(z.string().min(1)).min(2, {
					error: () => t("commands.testMatrix.atLeastRolesAreRequiredMatrix"),
				}),
			)
			.refine((roles) => new Set(roles).size === roles.length, {
				error: () => t("commands.testMatrix.rolesMustBeUnique"),
			}),
		flow: z.string().trim().min(1),
		var: z.array(flowVariableAssignment).optional(),
		env: z.string().trim().min(1).optional(),
		reporter: z.string().trim().min(1).optional(),
		junitProperty: z
			.array(
				z.string().regex(/^[^=]+=/, {
					error: () => t("commands.testMatrix.expectedKeyValue"),
				}),
			)
			.optional(),
	})
	.refine(
		({ junitProperty, reporter }) => !junitProperty || reporter === "junit",
		{
			error: () => t("commands.testMatrix.junitPropertyRequiresReporterJunit"),
		},
	);

type TestMatrixOptions = {
	customReporters?: CustomReporterRegistry;
	cwd?: string;
	runRole: <T>(
		environment: string,
		run: (runtime: FlowRuntime) => Promise<T>,
	) => Promise<T>;
};

type RoleResult = {
	role: string;
	results: StepResult[];
	error?: string;
};

/**
 * Multi-role parallel testing: runs the same flow simultaneously across
 * sessions with different auth (roles/environments) and diffs the results.
 *
 * Usage:
 *   boathook --session NAME test-matrix --roles admin,viewer,guest --flow checkout
 *   boathook --session NAME test-matrix --roles admin,viewer --flow dashboard --env staging
 *   boathook --session NAME test-matrix --roles admin,viewer --flow dashboard --reporter junit
 *   boathook --session NAME test-matrix --roles admin,viewer --flow dashboard --reporter junit --junit-property environment=ci
 */
export async function handleTestMatrix(
	config: CommandConfig | null,
	options: z.output<typeof testMatrixOptions>,
	{ customReporters, cwd, runRole }: TestMatrixOptions,
): Promise<Response> {
	if (!config) {
		return {
			ok: false,
			error: t("commands.testMatrix.noSessionConfigurationLoadedStartSession"),
		};
	}

	const { roles, flow: flowName, env: envName, reporter } = options;
	const vars = parseAssignments(options.var);
	if (reporter && !isKnownFlowReporter(reporter, customReporters)) {
		return {
			ok: false,
			code: "INVALID_ARGUMENTS",
			exitCode: 2,
			error:
				t("commands.testMatrix.invalidReporter") +
				reporter +
				t("commands.testMatrix.validReporters") +
				getFlowReporterNames(customReporters),
		};
	}

	const { flow, error: flowError } = resolveFlow(
		flowName,
		config.projectDir,
		cwd,
	);
	if (!flow) return { ok: false, error: flowError };
	const missing = missingFlowVariables(flow.variables, vars);
	if (missing.length)
		return {
			ok: false,
			error: t("commands.testMatrix.missingFlowVariables", {
				missing: missing.join(", "),
			}),
		};

	// Validate that each role has an environment config
	const environments = config.environments ?? {};
	const roleEnvironments: Array<{ role: string; envKey: string }> = [];
	for (const role of roles) {
		const prefixed = envName ? `${envName}-${role}` : role;
		const envKey = Object.hasOwn(environments, prefixed) ? prefixed : role;
		if (!Object.hasOwn(environments, envKey)) {
			const available = Object.keys(environments).join(", ");
			return {
				ok: false,
				error: t("commands.testMatrix.noEnvironmentConfigRoleTriedAnd", {
					role,
					prefixed,
					role2: role,
					available,
				}),
			};
		}
		if (roleEnvironments.some((entry) => entry.envKey === envKey))
			return {
				ok: false,
				error: t("commands.testMatrix.multipleRolesResolveSameEnvironment", {
					envKey,
				}),
			};
		roleEnvironments.push({ role, envKey });
	}

	const error = configuredLoginError();
	if (error) return { ok: false, error };
	const startTime = Date.now();

	const promises = roleEnvironments.map(
		async ({ role, envKey }): Promise<RoleResult> => {
			try {
				const { results, completed } = await runRole(envKey, (runtime) =>
					runFlow(flow, vars, runtime, { continueOnError: true }),
				);
				return {
					role,
					results,
					...(!completed &&
						!results.some(({ passed }) => !passed) && {
							error: t("commands.testMatrix.flowStoppedBeforeCompletion"),
						}),
				};
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				return {
					role,
					results: [],
					error: message,
				};
			}
		},
	);

	const roleResults = await Promise.all(promises);

	const durationMs = Date.now() - startTime;

	// Reporter output
	if (reporter) {
		const allResults: StepResult[] = [];
		for (const rr of roleResults) {
			if (rr.error) {
				allResults.push({
					stepNum: 1,
					description: t("commands.testMatrix.setup", { role: rr.role }),
					passed: false,
					error: rr.error,
				});
				continue;
			}
			for (const r of rr.results) {
				allResults.push({
					...r,
					description: /* i18n-technical: Machine-readable syntax or value */ `[${rr.role}] ${r.description}`,
				});
			}
		}
		const matrixName = `test-matrix-${flowName}`;
		const matrixPassed = allResults.every((r) => r.passed);
		const output = formatFlowReporter(
			matrixName,
			allResults,
			durationMs,
			reporter,
			customReporters,
			{ suiteProperties: parseAssignments(options.junitProperty) },
		);
		return matrixPassed ? output : { ok: false, error: commandText(output) };
	}

	// Format comparison report
	const lines: string[] = [];
	lines.push(
		t("commands.testMatrix.testMatrixRolesS", {
			flowName,
			length: roles.length,
			round: Math.round(durationMs / 1000),
		}),
	);
	lines.push("");

	let allPassed = true;

	for (const rr of roleResults) {
		if (rr.error) {
			lines.push(`  ✗ ${rr.role}: ERROR — ${rr.error}`);
			allPassed = false;
			continue;
		}

		const passed = rr.results.filter((r) => r.passed).length;
		const total = rr.results.length;
		const status = passed === total ? "✓" : "✗";
		if (passed !== total) allPassed = false;

		lines.push(
			t("commands.testMatrix.stepsPassed", {
				status,
				role: rr.role,
				passed,
				total,
			}),
		);
		for (const r of rr.results) {
			if (!r.passed) {
				lines.push(`      ✗ Step ${r.stepNum}: ${r.description} — ${r.error}`);
			}
		}
	}

	// Diff section: compare results across roles
	lines.push("");
	lines.push("Differences:");

	const referenceRole = roleResults[0];
	let hasDiffs = false;

	if (referenceRole && !referenceRole.error) {
		for (let i = 1; i < roleResults.length; i++) {
			const other = roleResults[i];
			if (!other || other.error) continue;

			const maxSteps = Math.max(
				referenceRole.results.length,
				other.results.length,
			);
			for (let s = 0; s < maxSteps; s++) {
				const refStep = referenceRole.results[s];
				const otherStep = other.results[s];

				if (!refStep || !otherStep) {
					hasDiffs = true;
					lines.push(
						`  Step ${s + 1}: ${referenceRole.role} ${refStep ? (refStep.passed ? "PASS" : "FAIL") : "N/A"} vs ${other.role} ${otherStep ? (otherStep.passed ? "PASS" : "FAIL") : "N/A"}`,
					);
				} else if (refStep.description !== otherStep.description) {
					hasDiffs = true;
					lines.push(
						"  Step " +
							(s + 1) +
							": " +
							referenceRole.role +
							" ran " +
							refStep.description +
							" while " +
							other.role +
							" ran " +
							otherStep.description,
					);
				} else if (refStep.passed !== otherStep.passed) {
					hasDiffs = true;
					lines.push(
						`  Step ${s + 1} (${refStep.description}): ${referenceRole.role} ${refStep.passed ? "PASS" : "FAIL"} vs ${other.role} ${otherStep.passed ? "PASS" : "FAIL"}`,
					);
				}
			}
		}
	}

	if (roleResults.some(({ error }) => error))
		lines.push(
			t("commands.testMatrix.setupFailuresPreventedComparingEveryRole"),
		);
	else if (!hasDiffs)
		lines.push(t("commands.testMatrix.allRolesRanSameStepsMatching"));

	if (allPassed) {
		return { ok: true, data: lines.join("\n") };
	}
	return { ok: false, error: lines.join("\n") };
}
