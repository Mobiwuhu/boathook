import { t } from "@boathook/i18n";
import { z } from "zod";
import {
	a11yStandards,
	auditCoverage,
	auditHeadings,
	auditTabOrder,
	auditTree,
	handleA11y,
} from "../a11y/handler.ts";
import {
	apiAssertOptions,
	handleApiAssert,
	prepareApiAssert,
} from "../api-assert.ts";
import { benchmarkOptions, handleBenchmark } from "../benchmark.ts";
import { handleConsole, listExceptions } from "../console.ts";
import {
	listNetwork,
	type NetworkPart,
	networkDetail,
	networkFrames,
	networkPart,
	prepareRequestFilters,
} from "../network.ts";
import { handlePerf, parseBudget } from "../perf.ts";
import { handleResponsive, parseBreakpoints } from "../responsive.ts";
import { handleSeo, parseSeoChecks } from "../seo.ts";
import {
	handleSubscribe,
	SUBSCRIBE_DEFAULT_IDLE_SECONDS,
	SUBSCRIBE_MAX_CAPTURE_SECONDS,
} from "../subscribe.ts";
import {
	callerPath,
	commandGroup,
	pageReport,
	parsedContextCommand,
	parsedPageCommand,
	readPage,
} from "./definition.ts";

function accessibilityView(description: string, read: typeof auditTree) {
	return parsedPageCommand({
		description,
		behavior: readPage,
		run: ({ request, page }) => read(page, !!request.json),
	});
}

function networkPartCommand(part: NetworkPart, description: string) {
	return parsedPageCommand({
		behavior: readPage,
		description,
		usage: t("help.diagnostics.sessionNameNetworkPartId", { part }),
		args: z.object({ id: z.string().min(1) }),
		options: z.object({
			filename: callerPath()
				.min(1)
				.optional()
				.meta({
					callerPath: true,
					description: t("help.diagnostics.networkFilename"),
				}),
		}),
		plan: () => ({ inspection: true }),
		run: ({ activeTabState, input, request, signal }) =>
			networkPart(activeTabState.diagnostics, input.args.id, part, {
				json: request.json,
				filename: input.options.filename,
				signal,
			}),
	});
}

export const diagnosticsCommands = {
	console: parsedPageCommand({
		behavior: readPage,
		description: t("help.diagnostics.readConsoleMessagesOrUncaughtJavascript"),
		usage: t("help.diagnostics.jsonSessionNameConsoleLevelLevel"),
		options: z.object({
			level: z.enum(["log", "info", "warning", "error", "debug"]).optional(),
			exceptions: z.boolean().default(false),
			clear: z.boolean().default(false),
		}),
		plan: ({ options }) => {
			if (options.level && options.exceptions)
				throw new Error(t("help.diagnostics.chooseLevelOrExceptions"));
			if (options.level && options.clear)
				throw new Error(t("help.diagnostics.chooseLevelOrClear"));
			return { inspection: !options.clear };
		},
		run: ({ request, activeTabState, input: { options } }) =>
			options.exceptions
				? listExceptions(
						activeTabState.diagnostics,
						options.clear,
						request.json,
					)
				: handleConsole(activeTabState.consoleBuffer, {
						level: options.level,
						clear: options.clear,
						json: request.json,
					}),
	}),
	network: commandGroup(
		{
			description: t("help.diagnostics.inspectRequestsRecordedSelectedTab"),
			usage: t("help.diagnostics.sessionNameNetworkCommand"),
		},
		{
			requests: parsedPageCommand({
				behavior: readPage,
				description: t(
					"help.diagnostics.listRecordedRequestsOptionalCombinedFilters",
				),
				usage: t("help.diagnostics.sessionNameNetworkRequestsFilterUrl"),
				options: z.object({
					filter: z
						.string()
						.optional()
						.describe(t("help.diagnostics.networkUrlRegularExpression")),
					type: z
						.string()
						.optional()
						.describe(t("help.diagnostics.networkType")),
					method: z
						.string()
						.optional()
						.describe(t("help.diagnostics.networkMethod")),
					status: z
						.string()
						.optional()
						.describe(t("help.diagnostics.networkStatus")),
					clear: z
						.boolean()
						.default(false)
						.describe(t("help.diagnostics.networkClear")),
				}),
				plan: ({ options }) => {
					const filters = prepareRequestFilters(options);
					return {
						inspection: !filters.clear,
						run: ({ activeTabState, request, signal }) =>
							listNetwork(
								activeTabState.diagnostics,
								filters,
								request.json,
								signal,
							),
					};
				},
			}),
			request: parsedPageCommand({
				behavior: readPage,
				description: t("help.diagnostics.showRequestAndResponseDetailsById"),
				usage: t("help.diagnostics.sessionNameNetworkRequestIdContent"),
				args: z.object({ id: z.string().min(1) }),
				options: z.object({
					content: z
						.enum(["none", "text", "all"])
						.default("none")
						.describe(t("help.diagnostics.networkContent")),
				}),
				plan: () => ({ inspection: true }),
				run: ({ activeTabState, input }) =>
					networkDetail(
						activeTabState.diagnostics,
						input.args.id,
						input.options.content,
					),
			}),
			frames: parsedPageCommand({
				behavior: readPage,
				description: t("help.diagnostics.networkFrames"),
				usage: t("help.diagnostics.networkFramesUsage"),
				args: z.object({ id: z.string().min(1) }),
				options: z.object({
					direction: z
						.enum(["sent", "received"])
						.optional()
						.describe(t("help.diagnostics.networkDirection")),
					content: z
						.enum(["none", "text", "all"])
						.default("text")
						.describe(t("help.diagnostics.networkFrameContent")),
				}),
				plan: () => ({ inspection: true }),
				run: ({ activeTabState, input }) =>
					networkFrames(
						activeTabState.diagnostics,
						input.args.id,
						input.options.direction,
						input.options.content,
					),
			}),
			"request-headers": networkPartCommand(
				"request-headers",
				t("help.diagnostics.showRequestHeadersById"),
			),
			"response-headers": networkPartCommand(
				"response-headers",
				t("help.diagnostics.showResponseHeadersById"),
			),
			"request-body": networkPartCommand(
				"request-body",
				t("help.diagnostics.showRequestBodyById"),
			),
			"response-body": networkPartCommand(
				"response-body",
				t("help.diagnostics.showResponseBodyById"),
			),
		},
	),
	a11y: commandGroup(
		{
			description: t("help.diagnostics.inspectPageAccessibility"),
			usage: t("help.diagnostics.sessionNameA11YAuditCoverage"),
		},
		{
			audit: parsedContextCommand({
				description: t("help.diagnostics.runAxeCorePageOrCss"),
				details:
					t("help.diagnostics.useSelectorOrRefInTop") +
					a11yStandards.join(", ") +
					/* i18n-technical: Machine-readable syntax or value */ ".",
				args: z.object({ selector: z.string().trim().min(1).optional() }),
				options: z.object({
					standard: z.enum(a11yStandards).optional(),
					exclude: z.string().trim().min(1).optional(),
				}),
				keepsSnapshot: true,
				run: ({ withPage, input, request }) =>
					withPage(({ page }) =>
						handleA11y(page, { ...input.args, ...input.options }, undefined, {
							json: request.json,
						}),
					),
			}),
			coverage: accessibilityView(
				t("help.diagnostics.measureAccessibilityCoverage"),
				auditCoverage,
			),
			tree: accessibilityView(
				t("help.diagnostics.readAccessibilityTree"),
				auditTree,
			),
			"tab-order": parsedContextCommand({
				description: t(
					"help.diagnostics.checkKeyboardTraversalAndRestoreFocus",
				),
				keepsSnapshot: true,
				run: ({ withPage, request }) =>
					withPage(({ page }) => auditTabOrder(page, !!request.json)),
			}),
			headings: accessibilityView(
				t("help.diagnostics.checkPageHeadingHierarchy"),
				auditHeadings,
			),
		},
	),
	benchmark: parsedContextCommand({
		description: t("help.diagnostics.measureCommandLatency"),
		usage: t("help.diagnostics.jsonSessionNameBenchmarkIterationsN"),
		options: benchmarkOptions,
		defaultTimeoutMs: 60_000,
		run: ({ request, sessionContext, input, withScratchPage }) =>
			withScratchPage(
				(scratchPage) =>
					handleBenchmark(
						{
							context: sessionContext,
							scratchPage,
						},
						{ iterations: input.options.iterations, json: request.json },
					),
				{ reuse: true },
			),
	}),
	perf: parsedPageCommand({
		behavior: readPage,
		description: t("help.diagnostics.measurePagePerformanceCoreWebVitals"),
		usage: t("help.diagnostics.jsonSessionNamePerfBudgetSpec"),
		options: z.object({ budget: z.string().optional() }),
		plan: ({ options }) => {
			const budget = parseBudget(options.budget);
			return {
				run: ({ page, request }) =>
					handlePerf(page, budget, { json: request.json }),
			};
		},
	}),
	responsive: parsedContextCommand({
		keepsSnapshot: true,
		description: t(
			"help.diagnostics.captureScreenshotsAcrossViewportBreakpoints",
		),
		usage: t("help.diagnostics.jsonSessionNameResponsiveBreakpointsSpec"),
		options: z.object({
			breakpoints: z.string().optional(),
			url: z
				.string()
				.refine(
					(value) => {
						const url = URL.parse(value);
						return (
							!!url &&
							["http:", "https:", "about:", "data:", "file:"].includes(
								url.protocol,
							)
						);
					},
					{ error: () => t("help.diagnostics.expectedAnAbsolutePageUrl") },
				)
				.optional(),
			out: callerPath().optional(),
		}),
		plan: ({ options }) => {
			const breakpoints = parseBreakpoints(options.breakpoints);
			return {
				run: ({ withPage, withScratchPage, request }) =>
					withPage(({ page }) =>
						withScratchPage((scratch) =>
							handleResponsive(scratch, {
								url: options.url ?? page.url(),
								out: options.out,
								breakpoints,
								json: request.json,
							}),
						),
					),
			};
		},
	}),
	seo: pageReport({
		description: t("help.diagnostics.runSeoAuditCurrentPage"),
		usage: t("help.diagnostics.jsonSessionNameSeoUrlCheck"),
		args: z.object({
			url: z
				.string()
				.refine(
					(value) => {
						const url = URL.parse(value);
						return (
							!!url &&
							/^https?:\/\//i.test(value) &&
							!url.username &&
							!url.password
						);
					},
					{ error: () => t("help.diagnostics.provideAnAbsoluteHttpSUrl") },
				)
				.optional(),
		}),
		options: z.object({
			check: z.string().optional(),
			score: z.boolean().optional(),
		}),
		plan: ({ args: { url }, options }) => {
			const checks = parseSeoChecks(options.check);
			const shared = { checks, score: options.score };
			if (url === undefined)
				return {
					read: ({ page, request }) =>
						handleSeo(page, { ...shared, json: request.json }),
				};
			return {
				scratch: ({ withScratchPage, request }) =>
					withScratchPage((page) =>
						handleSeo(page, {
							...shared,
							url,
							json: request.json,
						}),
					),
			};
		},
	}),
	subscribe: parsedPageCommand({
		behavior: readPage,
		description: t("help.diagnostics.collectBrowserEventsUntilPageGoes"),
		usage: t("help.diagnostics.sessionNameTimeoutMsSubscribeEvents", {
			SUBSCRIBE_MAX_CAPTURE_SECONDS,
			SUBSCRIBE_DEFAULT_IDLE_SECONDS,
		}),
		options: z.object({
			events: z.string().optional(),
			level: z.string().optional(),
			status: z.string().optional(),
			idleTimeout: z
				.number()
				.min(0.001)
				.max(SUBSCRIBE_MAX_CAPTURE_SECONDS)
				.default(SUBSCRIBE_DEFAULT_IDLE_SECONDS),
		}),
		run: ({
			page,
			activeTabState,
			input,
			executionDeadline,
			signal,
			request,
		}) =>
			handleSubscribe(
				page,
				activeTabState.consoleBuffer,
				input.options,
				{
					executionDeadline,
					signal,
				},
				request.json,
			),
	}),
	"api-assert": parsedPageCommand({
		behavior: readPage,
		description: t("help.diagnostics.assertApiRequestResponseFromBrowser"),
		usage: t("help.diagnostics.jsonSessionNameApiAssertUrl"),
		args: z.object({ pattern: z.string().min(1) }),
		options: apiAssertOptions,
		plan: ({ args, options }) => {
			const prepared = prepareApiAssert(options);
			return {
				run: ({ page, request }) =>
					handleApiAssert(page, args.pattern, prepared, !!request.json),
			};
		},
	}),
};
