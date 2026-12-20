import { t } from "@boathook/i18n";
import { z } from "incur";
import { FLOW_REPORTER_HELP } from "../../flows/reporters.ts";
import { flowVariableAssignment } from "../../flows/variables.ts";
import { handleAssertAi, modelOptions, resolveModel } from "../assert-ai.ts";
import { crawlArgs, crawlOptions, handleCrawl } from "../crawl/handler.ts";
import { handleDiffUrl } from "../diff.ts";
import {
	flowArguments,
	flowOptions,
	handleFlow,
	initFlowFromTemplate,
	listFlows,
} from "../flow.ts";
import {
	type FlowShareAction,
	handleFlowShare,
	planFlowShare,
} from "../flow-share.ts";
import { handleForm, parseFormData } from "../form.ts";
import { handleTestMatrix, testMatrixOptions } from "../test-matrix.ts";
import {
	vrtBaseline,
	vrtCheck,
	vrtInit,
	vrtList,
	vrtThreshold,
	vrtUpdate,
} from "../vrt.ts";
import { colorThreshold, screenshotDiffCommand } from "./artifacts.ts";
import { assertCommands } from "./assert.ts";
import {
	callerPath,
	commandGroup,
	inputAction,
	inspectCommand,
	parsedContextCommand,
	parsedPageCommand,
	parsedSessionCommand,
	readPage,
} from "./definition.ts";
import {
	snapshotViewAliases,
	snapshotViewInput,
	snapshotViewOptions,
} from "./snapshot-options.ts";

function shareFlow(action: FlowShareAction) {
	return parsedSessionCommand({
		description: {
			export: t("help.workflows.copyFlowCurrentDirectory"),
			import: t("help.workflows.installFlowFileGlobally"),
			publish: t("help.workflows.installProjectFlowGlobally"),
			install: t("help.workflows.installFlowFromGithub"),
		}[action],
		args: z.object({
			target: action === "import" ? callerPath() : z.string().min(1),
		}),
		plan: ({ args }) => {
			const source = planFlowShare(action, args.target);
			return {
				run: ({ request, config, signal }) =>
					handleFlowShare(source, config?.projectDir, request.cwd, signal),
			};
		},
	});
}
const promptWords = z
	.array(z.string())
	.min(1)
	.refine((words) => !!words.join(" ").trim(), {
		error: () => t("help.workflows.provideNonemptyPrompt"),
	});

export const workflowsCommands = {
	flow: commandGroup(
		{
			entry: "standalone",
			description: t("help.workflows.runListOrScaffoldReusableCommand"),
			usage: t("help.workflows.sessionNameFlowRunNameFile", {
				FLOW_REPORTER_HELP,
				example: "{{key}}",
			}),
		},
		{
			list: inspectCommand({
				description: t("help.workflows.listNamedFlows"),
				options: z.object({ shared: z.boolean().optional() }),
				run: ({ input, config, request }) =>
					listFlows(config?.projectDir, request.json, input.options.shared),
			}),
			init: parsedSessionCommand({
				description: t("help.workflows.scaffoldReusableFlow"),
				args: z.object({ template: z.string(), name: z.string().optional() }),
				options: z.object({ force: z.boolean().optional() }),
				run: ({ input, config }) =>
					initFlowFromTemplate(
						input.args.template,
						input.args.name,
						input.options.force,
						config?.projectDir,
					),
			}),
			export: shareFlow("export"),
			import: shareFlow("import"),
			publish: shareFlow("publish"),
			install: shareFlow("install"),
			run: parsedSessionCommand({
				description: t("help.workflows.runNamedFlowOrJsonFile"),
				args: flowArguments,
				options: flowOptions,
				run: ({ request, config, customReporters, input, flowRuntime }) =>
					handleFlow(input.args, input.options, flowRuntime, {
						projectDir: config?.projectDir,
						cwd: request.cwd,
						json: request.json,
						reporters: customReporters,
					}),
			}),
		},
	),
	assert: assertCommands,
	form: parsedPageCommand({
		behavior: inputAction("unheld"),
		description: t("help.workflows.bulkFillFormFieldsInOne"),
		usage: t("help.workflows.sessionNameFormDataFieldValue"),
		options: z.object({
			data: z.string(),
		}),
		plan: ({ options }) => {
			const fields = parseFormData(options.data);
			return { run: (context) => handleForm(context, fields) };
		},
	}),
	"test-matrix": parsedSessionCommand({
		entry: "standalone",
		description: t("help.workflows.runSameFlowAcrossMultipleRoles"),
		usage: t("help.workflows.sessionNameTestMatrixRolesRole1", {
			FLOW_REPORTER_HELP,
		}),
		options: testMatrixOptions,

		timeoutExempt: true,
		run: ({ request, config, customReporters, runRole, input }) =>
			handleTestMatrix(config, input.options, {
				customReporters,
				cwd: request.cwd,
				runRole,
			}),
	}),
	"assert-ai": parsedPageCommand({
		behavior: readPage,
		description: t("help.workflows.aiPoweredVisualAssertionUsingVision"),
		usage: t("help.workflows.sessionNameAssertAiAssertionModel"),
		args: z.object({ assertion: promptWords }),
		options: modelOptions,
		plan: ({ args, options }) => {
			const model = resolveModel(options);
			return {
				run: ({ page, environment }) =>
					handleAssertAi(
						page,
						args.assertion.join(" "),
						model,
						environment.saveImage,
					),
			};
		},
	}),
	diff: commandGroup(
		{
			description: t("help.workflows.compareScreenshotsOrPageUrls"),
			usage: t("help.workflows.sessionNameDiffScreenshotUrl"),
		},
		{
			screenshot: screenshotDiffCommand,
			url: parsedContextCommand({
				description: t(
					"help.workflows.compareAccessibilityStructureAndOptionallyScreenshots",
				),
				usage: t("help.workflows.jsonSessionNameDiffUrlUrl1"),
				args: z.object({
					baseline: z.url({ protocol: /^https?$/ }),
					current: z.url({ protocol: /^https?$/ }),
				}),
				options: snapshotViewOptions.extend({
					screenshot: z.boolean().optional(),
					full: z.boolean().optional(),
					threshold: colorThreshold,
					flow: z.string().trim().min(1).optional(),
					var: z.array(flowVariableAssignment).optional(),
					waitUntil: z
						.enum(["load", "domcontentloaded", "networkidle"])
						.optional(),
				}),
				alias: snapshotViewAliases,
				keepsSnapshot: true,
				plan: ({ options }) => {
					if (
						!options.screenshot &&
						(options.full || options.threshold !== undefined)
					)
						throw new Error(
							t("help.workflows.fullAndThresholdRequireScreenshot"),
						);
					if (options.var?.length && !options.flow)
						throw new Error(t("help.workflows.varRequiresFlow"));
					return {};
				},
				run: ({
					withScratchPage,
					request,
					config,
					executionDeadline,
					signal,
					input: { args, options },
				}) =>
					withScratchPage((page) =>
						handleDiffUrl(
							page,
							args.baseline,
							args.current,
							{
								...options,
								...snapshotViewInput(options),
								vars: options.var,
							},
							{
								config,
								cwd: request.cwd,
								json: request.json,
								deadline: executionDeadline,
								signal,
							},
						),
					),
			}),
		},
	),
	crawl: parsedContextCommand({
		description: t("help.workflows.multiPageCrawlAndScrapePipeline"),
		usage: t("help.workflows.sessionNameCrawlUrlOptionsCrawl"),
		args: crawlArgs,
		options: crawlOptions,
		keepsSnapshot: true,
		run: ({ withScratchPage, input, request }) =>
			withScratchPage((page) =>
				handleCrawl(page, input.args.url, input.options, request.json),
			),
	}),
	vrt: commandGroup(
		{
			description: t("help.workflows.visualRegressionTestingWorkflow"),
			usage: t("help.workflows.sessionNameVrtInitBaselineCheck"),
		},
		{
			init: parsedSessionCommand({
				description: t("help.workflows.initializeVrtDirectoryAndConfiguration"),
				run: () => vrtInit(),
			}),
			baseline: parsedContextCommand({
				description: t(
					"help.workflows.captureBaselineScreenshotsTemporaryPage",
				),
				options: z.object({ url: z.array(z.url()).optional() }),
				run: ({ input, withScratchPage, executionDeadline }) =>
					withScratchPage((page) =>
						vrtBaseline(page, input.options.url, executionDeadline),
					),
			}),
			check: parsedContextCommand({
				description: t(
					"help.workflows.compareTemporaryPageScreenshotsTheirBaselines",
				),
				options: z.object({
					threshold: vrtThreshold.optional(),
					url: z.array(z.url()).optional(),
				}),
				run: ({ input, request, withScratchPage, executionDeadline }) =>
					withScratchPage((page) =>
						vrtCheck(page, {
							...input.options,
							json: request.json,
							deadline: executionDeadline,
						}),
					),
			}),
			update: parsedSessionCommand({
				description: t("help.workflows.acceptLatestScreenshotsAsNewBaselines"),
				options: z.object({
					all: z.boolean().optional(),
					only: z.string().min(1).optional(),
				}),
				plan: ({ options: { all, only } }) => {
					if (all && !only) return { run: () => vrtUpdate({ all: true }) };
					if (only && !all) return { run: () => vrtUpdate({ name: only }) };
					throw new Error(t("help.workflows.specifyEitherAllOrOnlyName"));
				},
			}),
			list: inspectCommand({
				description: t("help.workflows.listBaselineScreenshotFiles"),
				run: ({ request }) => vrtList(request.json ?? false),
			}),
		},
	),
};
