import { t } from "@boathook/i18n";
import { z } from "zod";
import { singleElement } from "../../browser/refs.ts";
import { jsonResponse } from "../../ipc/result.ts";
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
import { GOTO_TIMEOUT_MS, handleGoto } from "../goto.ts";
import { navigateHistory } from "../history.ts";
import { handleHtml } from "../html.ts";
import { elementActions, runElementAction } from "../locator-actions.ts";
import { handlePress, releasedModifiers } from "../press.ts";
import { handleReload } from "../reload.ts";
import {
	prepareScript,
	scriptArguments,
	scriptOptions,
	scriptStdin,
} from "../run-code.ts";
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
	invalidArguments,
	parsedContextCommand,
	parsedPageCommand,
	readPage,
} from "./definition.ts";
import { domCommands } from "./dom.ts";
import { findCommands } from "./find.ts";
import { inputCommands } from "./input.ts";
import {
	snapshotInput,
	snapshotOptions,
	snapshotViewAliases,
} from "./snapshot-options.ts";

export const pageCommands = {
	...domCommands,
	goto: parsedPageCommand({
		defaultTimeoutMs: GOTO_TIMEOUT_MS,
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
				run: async ({ page, environment, request }) => {
					if (display) await environment.setDisplay(display);
					return handleGoto(
						page,
						args.url,
						display,
						request.json,
						request.timeout,
					);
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
				? handleText(context.target(), context.request.json)
				: runElementAction(
						context,
						target,
						(root) => singleElement(root, target),
						elementActions.text.run,
					);
		},
	}),
	snapshot: parsedPageCommand({
		behavior: readPage,
		description: t("help.page.showSelectedDocumentSAccessibilityTree"),
		usage: t("help.page.jsonSessionNameSnapshotInteractiveSelector"),
		options: snapshotOptions,
		alias: snapshotViewAliases,
		plan: ({ options }) => {
			const input = snapshotInput(options);
			return {
				run: ({ target, request, identity }) =>
					input.since && !request.json
						? invalidArguments(t("commands.snapshot.sinceNeedsJson"))
						: handleSnapshot(target(), {
								...input,
								json: request.json,
								identity,
							}),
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
				run: ({ target, request }) =>
					handleScroll(target(), operation, {
						selector,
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
		run: ({ target, request, input }) =>
			handleScrollIntoView(target(), input.args.target, {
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
			run: ({ page, request }) =>
				handlePress(page.keyboard, keys, request.json),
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
						run: async ({ environment, request }) => {
							await environment.setDisplay(display);
							if (request.json) return jsonResponse({ applied: display });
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
		behavior: { effect: "invalidate" },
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
		readCliInput: { field: "stdin", value: true, read: evalStdin },
		plan: ({ args, options }) => {
			const expression = evalArguments(args.expression ?? [], !!options.stdin);
			return { run: ({ target }) => handleEval(target(), expression) };
		},
	}),
	"run-code": parsedContextCommand({
		description: t("help.page.runCode"),
		usage: t("help.page.runCodeUsage"),
		args: scriptArguments,
		options: scriptOptions,
		syntax: "delimited",
		readCliInput: { field: "input", value: "-", read: scriptStdin },
		plan: ({ args, options }) => {
			const prepare = prepareScript(args, options);
			return {
				actionTarget: "page",
				run: ({ request, config, withPage }) =>
					withPage(({ script }) =>
						script(prepare(request.cwd ?? config?.projectDir ?? process.cwd())),
					),
			};
		},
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
		behavior: { effect: "wait" },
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
				return {
					behavior: { effect: "invalidate" },
					run: (ctx) => handleDownload(ctx, options, download),
				};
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
				run: ({ target, request, executionDeadline, signal }) =>
					handleWait(
						target,
						args.target,
						options,
						{ executionDeadline, signal },
						!!request.json,
						condition,
					),
			};
		},
	}),
	url: parsedPageCommand({
		behavior: readPage,
		description: t("help.page.printTopLevelTabUrlIndependent"),
		run: ({ page, request }) => handleUrl(page, request.json),
	}),
	back: parsedPageCommand({
		defaultTimeoutMs: 10_000,
		behavior: changePage,
		description: t("help.page.navigateBackInHistory"),
		run: ({ page, request }) => navigateHistory(page, "back", request.json),
	}),
	forward: parsedPageCommand({
		defaultTimeoutMs: 10_000,
		behavior: changePage,
		description: t("help.page.navigateForwardInHistory"),
		run: ({ page, request }) => navigateHistory(page, "forward", request.json),
	}),
	reload: parsedPageCommand({
		defaultTimeoutMs: 10_000,
		behavior: changePage,
		description: t("help.page.reloadCurrentPage"),
		usage: t("help.page.sessionNameReloadHardFlagsHard"),
		options: z.object({ hard: z.boolean().optional() }),
		plan: ({ options }) => ({ exclusive: options.hard }),

		run: ({ page, input, request }) =>
			handleReload(page, input.options.hard, request.json),
	}),
	attr: parsedPageCommand({
		behavior: readPage,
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

		run: ({ target, input, request }) =>
			handleUpload(target(), input.args, request.json),
	}),
	html: parsedPageCommand({
		behavior: readPage,
		description: t("help.page.readDocumentOrElementHtml"),
		usage: t("help.page.sessionNameHtmlSelectorRefInner"),
		args: z.object({ target: z.string().trim().min(1).optional() }),
		options: z.object({ inner: z.boolean().optional() }),
		run: ({ target, request, input }) =>
			handleHtml(target(), input.args.target, {
				inner: input.options.inner,
				json: request.json,
			}),
	}),
	title: parsedPageCommand({
		behavior: readPage,
		description: t("help.page.getTopLevelTabTitleIndependent"),
		run: ({ page, request }) => handleTitle(page, request.json),
	}),
	"element-count": parsedPageCommand({
		behavior: readPage,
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
				behavior: readPage,
				description: t("help.page.extractOneHtmlTableAsStructured"),
				args: z.object({ selector: z.string().trim().min(1) }),
				options: z.object({ csv: z.boolean().optional() }),
				run: ({ target, input, request }) =>
					extractTable(target(), input.args.selector, {
						csv: input.options.csv,
						json: request.json,
					}),
			}),
			links: parsedPageCommand({
				behavior: readPage,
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
				behavior: readPage,
				description: t("help.page.extractMetadataFromDocument"),
				run: ({ target, request }) => extractMeta(target(), request.json),
			}),
			select: parsedPageCommand({
				behavior: readPage,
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
