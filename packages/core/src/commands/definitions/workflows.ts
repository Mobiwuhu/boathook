import { t } from "@boathook/i18n";
import { z } from "zod";
import { handleAssertAi, modelOptions, resolveModel } from "../assert-ai.ts";
import { crawlArgs, crawlOptions, handleCrawl } from "../crawl/handler.ts";
import { handleDiffUrl } from "../diff.ts";
import { handleForm, parseFormData } from "../form.ts";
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

const promptWords = z
	.array(z.string())
	.min(1)
	.refine((words) => !!words.join(" ").trim(), {
		error: () => t("help.workflows.provideNonemptyPrompt"),
	});

export const workflowsCommands = {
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
	"assert-ai": parsedPageCommand({
		behavior: readPage,
		description: t("help.workflows.aiPoweredVisualAssertionUsingVision"),
		usage: t("help.workflows.sessionNameAssertAiAssertionModel"),
		args: z.object({ assertion: promptWords }),
		options: modelOptions,
		plan: ({ args, options }) => {
			const model = resolveModel(options);
			return {
				run: ({ page, environment, signal, executionDeadline, request }) =>
					handleAssertAi(
						page,
						args.assertion.join(" "),
						model,
						environment.saveImage,
						{ signal, executionDeadline },
						request.json,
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
					return {};
				},
				run: ({ withScratchPage, request, signal, input: { args, options } }) =>
					withScratchPage((page) =>
						handleDiffUrl(
							page,
							args.baseline,
							args.current,
							{
								...options,
								...snapshotViewInput(options),
							},
							{
								json: request.json,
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
		run: ({ withScratchPage, input, request, signal }) =>
			withScratchPage((page) =>
				handleCrawl(page, input.args.url, input.options, request.json, signal),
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
				run: ({ request }) => vrtInit(request.json),
			}),
			baseline: parsedContextCommand({
				description: t(
					"help.workflows.captureBaselineScreenshotsTemporaryPage",
				),
				options: z.object({ url: z.array(z.url()).optional() }),
				run: ({ input, withScratchPage, request }) =>
					withScratchPage((page) =>
						vrtBaseline(page, input.options.url, request.json),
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
				run: ({ input, request, withScratchPage }) =>
					withScratchPage((page) =>
						vrtCheck(page, {
							...input.options,
							json: request.json,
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
					if (all && !only)
						return {
							run: ({ request }) => vrtUpdate({ all: true }, request.json),
						};
					if (only && !all)
						return {
							run: ({ request }) => vrtUpdate({ name: only }, request.json),
						};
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
