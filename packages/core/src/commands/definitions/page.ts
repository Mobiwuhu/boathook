import { t } from "@boathook/i18n";
import { z } from "incur";
import { singleElement } from "../../browser/refs.ts";
import { resolveTimeout } from "../../runtime/timeout.ts";
import { handleAttr } from "../attr.ts";
import { downloadOptions, handleDownload } from "../download.ts";
import { handleElementCount } from "../element-count.ts";
import { evalArguments, evalStdin, handleEval } from "../eval.ts";
import {
	extractLinks,
	extractMeta,
	extractSelect,
	extractTable,
	prepareLinkFilter,
} from "../extract.ts";
import { handleGoto } from "../goto.ts";
import { navigateHistory } from "../history.ts";
import { handleHtml } from "../html.ts";
import { elementActions, runElementAction } from "../locator-actions.ts";
import { handlePress, releasedModifiers } from "../press.ts";
import { handleReload } from "../reload.ts";
import {
	scriptArguments,
	scriptInput,
	scriptOptions,
	scriptStdin,
} from "../run.ts";
import { handleScroll, handleScrollIntoView, parseScroll } from "../scroll.ts";
import { handleSnapshot } from "../snapshot.ts";
import { handleText } from "../text.ts";
import { handleTitle } from "../title.ts";
import { handleUpload } from "../upload.ts";
import { handleUrl } from "../url.ts";
import { describeDisplay, getViewport, resolveViewport } from "../viewport.ts";
import {
	handleWait,
	parseWaitCondition,
	waitArguments,
	waitOptions,
} from "../wait.ts";
import {
	callerPath,
	changePage,
	commandGroup,
	inputAction,
	parsedContextCommand,
	parsedPageCommand,
	readDocument,
	readPage,
} from "./definition.ts";
import { domCommands } from "./dom.ts";
import { findCommands } from "./find.ts";
import { inputCommands } from "./input.ts";
import {
	snapshotViewAliases,
	snapshotViewInput,
	snapshotViewOptions,
} from "./snapshot-options.ts";

export const pageCommands = {
	...domCommands,
	goto: parsedPageCommand({
		behavior: changePage,
		description: t("help.page.navigateUrlAndReportTitleFinal"),
		args: z.object({ url: z.string().min(1) }),
		options: z.object({
			viewport: z
				.string()
				.min(1)
				.optional()
				.describe(t("help.page.setViewportBeforeNavigatingEG")),
			device: z
				.string()
				.min(1)
				.optional()
				.describe(t("help.page.usePlaywrightDeviceEGIphone")),
			preset: z
				.string()
				.min(1)
				.optional()
				.describe(t("help.page.useMobileTabletOrDesktopPreset")),
		}),
		plan: ({ args, options }) => {
			const { device, preset, viewport } = options;
			const display =
				device || preset || viewport
					? resolveViewport({ size: viewport, device, preset })
					: undefined;
			return {
				exclusive: !!display,
				run: async ({ page, environment, request }) => {
					if (display) await environment.setDisplay(display);
					return handleGoto(page, args.url, display, request.json);
				},
			};
		},
	}),
	text: parsedPageCommand({
		description: t("help.page.readRenderedTextFromDocumentOr"),
		usage: t("help.page.sessionNameTextSelectorRef"),
		args: z.object({ target: z.string().trim().min(1).optional() }),
		behavior: elementActions.text.behavior,
		run: (context) => {
			const { target } = context.input.args;
			return target === undefined
				? handleText(context.target())
				: runElementAction(
						context,
						target,
						(root) => singleElement(root, target),
						elementActions.text.run,
					);
		},
	}),
	snapshot: parsedPageCommand({
		behavior: readDocument,
		description: t("help.page.showSelectedDocumentSAccessibilityTree"),
		usage: t("help.page.jsonSessionNameSnapshotInteractiveSelector"),
		options: snapshotViewOptions,
		alias: snapshotViewAliases,
		run: ({
			target,
			request,
			identity,
			signal,
			executionDeadline,
			input: { options },
		}) =>
			handleSnapshot(target(), {
				...snapshotViewInput(options),
				deadline: executionDeadline,
				json: request.json,
				identity,
				signal,
			}),
	}),
	run: parsedContextCommand({
		description: t("help.page.runProjectScriptActivePage"),
		usage: t("help.page.sessionNameRunFileInputJson"),
		args: scriptArguments,
		options: scriptOptions,
		syntax: "delimited",
		readCliInput: scriptStdin,
		plan: ({ args, options }) => {
			const read = scriptInput(options);
			return {
				run: ({ request, config, withPage }) => {
					const data = read(request.cwd ?? config?.projectDir ?? process.cwd());
					return withPage(({ script }) => script({ args, ...data }));
				},
			};
		},
	}),
	...inputCommands,
	find: findCommands,
	scroll: parsedPageCommand({
		behavior: inputAction("direct"),
		syntax: "delimited",
		description: t("help.page.scrollSelectedFrameOrContainerAnd"),
		usage: t("help.page.sessionNameScrollUpDownLeft"),
		args: z.object({
			target: z
				.string()
				.optional()
				.describe(t("help.page.directionTopBottomOrHorizontalCoordinate")),
			distanceOrY: z
				.string()
				.optional()
				.describe(t("help.page.relativeDistanceInCssPixelsOr")),
		}),
		options: z.object({
			selector: z
				.string()
				.optional()
				.describe(t("help.page.scrollOnlyThisContainerInSelected")),
		}),
		plan: ({ args, options: { selector } }) => {
			if (selector?.trim() === "")
				throw new Error(t("help.page.provideNonEmptySelector"));
			const operation = parseScroll(args.target, args.distanceOrY, selector);
			return {
				run: ({ target, request, executionDeadline }) =>
					handleScroll(target(), operation, {
						selector,
						deadline: executionDeadline,
						json: request.json,
					}),
			};
		},
	}),
	scrollintoview: parsedPageCommand({
		behavior: inputAction("direct"),
		description: t("help.page.scrollCssSelectorOrElementReference"),
		args: z.object({
			target: z
				.string()
				.refine((value) => value.trim() !== "", {
					error: () => t("help.page.provideNonEmptyTarget"),
				})
				.describe(t("help.page.cssSelectorOrRef")),
		}),
		run: ({ target, request, input, executionDeadline }) =>
			handleScrollIntoView(target(), input.args.target, {
				deadline: executionDeadline,
				json: request.json,
			}),
	}),
	press: parsedPageCommand({
		behavior: changePage,
		description: t("help.page.sendKeyboardKeyPresses"),
		usage: t("help.page.sessionNamePressKeyKeyPress"),
		args: z.object({ keys: z.array(z.string()).min(1) }),
		plan: ({ args: { keys } }) => ({
			behavior: {
				effect: "change",
				inputUse: { releasedModifiers: releasedModifiers(keys) },
			},
			run: ({ page }) => handlePress(page.keyboard, keys),
		}),
	}),
	viewport: commandGroup(
		{
			description: t("help.page.inspectActualViewportOrConfigureThis"),
			usage: t("help.page.sessionNameViewportGetShowCurrent"),
		},
		{
			get: parsedPageCommand({
				behavior: readPage,
				description: t("help.page.showActualGeometrySettingsNewTab"),
				plan: () => ({ inspection: true }),
				run: ({ environment, request }) =>
					getViewport(environment, request.json),
			}),
			set: parsedPageCommand({
				behavior: { effect: "invalidate" },
				description: t("help.page.setViewportSize"),
				args: z.object({
					size: z.string().optional(),
					height: z.string().optional(),
					scale: z.string().optional(),
				}),
				options: z.object({
					device: z.string().optional(),
					preset: z.string().optional(),
				}),

				plan: ({ args, options }) => {
					if (!args.size && !options.device && !options.preset)
						throw new Error(t("help.page.specifySizeDeviceOrPreset"));
					const display = resolveViewport({ ...args, ...options });
					return {
						exclusive: true,
						run: async ({ environment }) => {
							await environment.setDisplay(display);
							return {
								ok: true,
								data: t("help.page.viewportSet", {
									value: describeDisplay(display),
								}),
							};
						},
					};
				},
			}),
		},
	),
	eval: parsedPageCommand({
		behavior: { effect: "invalidate", documentOnly: true },
		description: t("help.page.runJavascriptInSelectedDocument"),
		usage: t("help.page.sessionNameEvalExpressionSessionName"),
		args: z.object({
			expression: z.array(z.string()).optional().meta({ literal: true }),
		}),
		options: z.object({
			stdin: z
				.boolean()
				.optional()
				.describe(t("help.page.readExpressionFromStandardInputCli")),
		}),

		syntax: "delimited",
		readCliInput: evalStdin,
		plan: ({ args, options }) => {
			const expression = evalArguments(args.expression ?? [], !!options.stdin);
			return { run: ({ target }) => handleEval(target(), expression) };
		},
	}),
	"page-eval": parsedContextCommand({
		description: t("help.page.runPlaywrightPageLevelOperations"),
		usage: t("help.page.sessionNamePageEvalExpressionEvaluates"),
		args: z.object({
			expression: z
				.array(z.string(), { error: () => t("help.page.missingExpression") })
				.min(1, { error: () => t("help.page.missingExpression") })
				.refine((words) => !!words.join(" ").trim(), {
					error: () => t("help.page.missingExpression"),
				})
				.meta({ literal: true }),
		}),
		syntax: "delimited",
		run: ({ withPage, input }) =>
			withPage(({ script }) => script({ expression: input.args.expression })),
	}),
	download: parsedPageCommand({
		behavior: { effect: "activate", inputUse: "pointer" },
		description: t("help.page.clickSingleTargetAndSaveIts"),
		args: z.object({
			selector: z.string().trim().min(1),
			path: callerPath().min(1).meta({ callerPath: true }),
		}),
		options: downloadOptions,
		run: (ctx) =>
			handleDownload(
				ctx,
				ctx.input.options,
				ctx.input.args.path,
				ctx.input.args.selector,
			),
	}),
	wait: parsedPageCommand({
		behavior: { effect: "invalidate" },
		description: t("help.page.waitConditionInSelectedDocumentOr"),
		usage: t("help.page.sessionNameWaitSelectorRefState"),
		args: waitArguments,
		options: waitOptions,
		plan: ({ args, options }) => {
			const {
				download,
				expectType,
				expectMinSize,
				expectMaxSize,
				...conditions
			} = options;
			if (download !== undefined) {
				if (
					args.target !== undefined ||
					Object.values(conditions).some((v) => v !== undefined)
				)
					throw new Error(t("help.page.downloadCannotBeCombinedAnotherWait"));
				return { run: (ctx) => handleDownload(ctx, options, download) };
			}
			if (
				expectType !== undefined ||
				expectMinSize !== undefined ||
				expectMaxSize !== undefined
			)
				throw new Error(t("help.page.fileExpectationsRequireDownload"));
			const condition = parseWaitCondition(args.target, options);
			if ("error" in condition) throw new Error(condition.error);
			return {
				behavior: {
					effect: "invalidate",
					documentOnly: options.fn !== undefined,
				},
				run: ({ target, request, config, executionDeadline, signal }) =>
					handleWait(
						target,
						args.target,
						options,
						executionDeadline === undefined
							? resolveTimeout(request.timeout, config?.timeout)
							: Math.max(1, executionDeadline - performance.now()),
						signal,
						!!request.json,
						condition,
					),
			};
		},
	}),
	url: parsedPageCommand({
		behavior: readDocument,
		description: t("help.page.printTopLevelTabUrlIndependent"),
		run: ({ page }) => handleUrl(page),
	}),
	back: parsedPageCommand({
		behavior: changePage,
		description: t("help.page.navigateBackInHistory"),
		run: ({ page }) => navigateHistory(page, "back"),
	}),
	forward: parsedPageCommand({
		behavior: changePage,
		description: t("help.page.navigateForwardInHistory"),
		run: ({ page }) => navigateHistory(page, "forward"),
	}),
	reload: parsedPageCommand({
		behavior: changePage,
		description: t("help.page.reloadCurrentPage"),
		usage: t("help.page.sessionNameReloadHardFlagsHard"),
		options: z.object({ hard: z.boolean().optional() }),
		plan: ({ options }) => ({ exclusive: options.hard }),

		run: ({ page, input }) => handleReload(page, input.options.hard),
	}),
	attr: parsedPageCommand({
		behavior: readDocument,
		description: t("help.page.readOneAttributeOrListAll"),
		usage: t("help.page.sessionNameAttrSelectorRefAttribute"),
		args: z.object({
			target: z.string().trim().min(1),
			attribute: z.string().trim().min(1).optional(),
		}),
		run: ({ target, request, input }) =>
			handleAttr(
				target(),
				input.args.target,
				input.args.attribute,
				request.json,
			),
	}),
	upload: parsedPageCommand({
		behavior: changePage,
		description: t("help.page.setFileSFileInputBy"),
		usage: t("help.page.sessionNameUploadSelectorRefFile"),
		args: z.object({
			target: z.string().min(1),
			files: z.array(callerPath().min(1).meta({ callerPath: true })).min(1),
		}),

		run: ({ target, input, executionDeadline }) =>
			handleUpload(target(), input.args, executionDeadline),
	}),
	html: parsedPageCommand({
		behavior: readDocument,
		description: t("help.page.readDocumentOrElementHtml"),
		usage: t("help.page.sessionNameHtmlSelectorRefInner"),
		args: z.object({ target: z.string().trim().min(1).optional() }),
		options: z.object({ inner: z.boolean().optional() }),
		run: ({ target, request, input, executionDeadline }) =>
			handleHtml(target(), input.args.target, {
				inner: input.options.inner,
				json: request.json,
				deadline: executionDeadline,
			}),
	}),
	title: parsedPageCommand({
		behavior: readDocument,
		description: t("help.page.getTopLevelTabTitleIndependent"),
		run: ({ page }) => handleTitle(page),
	}),
	"element-count": parsedPageCommand({
		behavior: readDocument,
		description: t("help.page.countElementsMatchingSelector"),
		usage: t("help.page.sessionNameElementCountSelectorRef"),
		args: z.object({
			target: z
				.string({ error: () => t("help.page.usageElementCountSelectorRef") })
				.trim()
				.min(1),
		}),

		run: ({ target, input, request }) =>
			handleElementCount(target(), input.args.target, request.json),
	}),
	extract: commandGroup(
		{
			description: t("help.page.extractStructuredDataFromPage"),
			usage: t("help.page.jsonSessionNameExtractTableSelector"),
		},
		{
			table: parsedPageCommand({
				behavior: readDocument,
				description: t("help.page.extractOneHtmlTableAsStructured"),
				args: z.object({ selector: z.string().trim().min(1) }),
				options: z.object({ csv: z.boolean().optional() }),
				run: ({ target, input, request, executionDeadline }) =>
					extractTable(target(), input.args.selector, {
						csv: input.options.csv,
						json: request.json,
						deadline: executionDeadline,
					}),
			}),
			links: parsedPageCommand({
				behavior: readDocument,
				description: t("help.page.extractLinkTextAndAddressesOptionally"),
				options: z.object({ filter: z.string().min(1).optional() }),
				plan: ({ options }) => {
					const filter = prepareLinkFilter(options.filter);
					return {
						run: ({ target, request }) =>
							extractLinks(target(), filter, request.json),
					};
				},
			}),
			meta: parsedPageCommand({
				behavior: readDocument,
				description: t("help.page.extractMetadataFromDocument"),
				run: ({ target, request }) => extractMeta(target(), request.json),
			}),
			select: parsedPageCommand({
				behavior: readDocument,
				description: t("help.page.extractMatchingElementsTextOrAn"),
				args: z.object({ selector: z.string().trim().min(1) }),
				options: z.object({
					attr: z
						.string()
						.regex(/^\S+$/, {
							error: () => t("help.page.expectedAnAttributeName"),
						})
						.optional(),
				}),
				run: ({ target, input, request }) =>
					extractSelect(
						target(),
						input.args.selector,
						input.options.attr,
						request.json,
					),
			}),
		},
	),
};
