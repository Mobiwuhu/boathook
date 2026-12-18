import { t } from "@boathook/i18n";
import { type Parser, z } from "incur";
import { MAX_INPUT_HOLD_MS } from "../../browser/input-holds.ts";
import { singleElement } from "../../browser/refs.ts";
import { jsonResponse, type Response } from "../../ipc/result.ts";
import { browserTimeout } from "../../runtime/timeout.ts";
import { handleTouch } from "../gesture.ts";
import { handleFocus, handleKeyboard, handleType } from "../keyboard.ts";
import {
	type Action,
	type ElementInvocation,
	elementActions,
	resolveElementTarget,
	runElementAction,
	type TargetOptions,
} from "../locator-actions.ts";
import {
	clickOptions,
	dragPointer,
	durationMs,
	motionOptions,
	moveArgs,
	movePointer,
	wheelArgs,
	wheelPointer,
} from "../pointer.ts";
import { handleSelect } from "../select.ts";
import {
	changePage,
	commandGroup,
	inputAction,
	type PageBehavior,
	type PageCommand,
	parsedPageCommand,
} from "./definition.ts";

const locatorOptions = z.object({
	name: z.string().min(1).optional(),
	exact: z.boolean().optional(),
	index: z.string().optional(),
});

const locatorArgs = z.object({
	selector: z.string().optional().meta({ alternative: "name" }),
});
function locatorCommand<A extends z.ZodObject, O extends z.ZodObject>(
	action: Action,
	spec: {
		description: string;
		usage: string;
		behavior: PageBehavior;
		args: A;
		options: O;
		plan?: (
			options: Parser.parse.ReturnType<undefined, O>["options"],
		) => PageBehavior;
		run: (
			element: ElementInvocation,
			values: Parser.parse.ReturnType<A, O>["args"],
			options: Parser.parse.ReturnType<undefined, O>["options"],
		) => Promise<Response>;
	},
): PageCommand {
	return parsedPageCommand<A, O>({
		behavior: spec.behavior,
		syntax: "delimited",
		description: spec.description,
		usage: spec.usage,
		args: spec.args,
		options: spec.options,
		plan({ args, options }) {
			const targetOptions = options as TargetOptions & { near?: string };
			const { name, exact, index, near } = targetOptions;
			const address = name ?? (args as { selector?: string }).selector;
			if (!address?.trim())
				throw new Error(t("help.input.provideNonEmptyTarget"));
			if (exact && !name) throw new Error(t("help.input.exactRequiresName"));
			if (
				index !== undefined &&
				(!/^[0-9]+$/.test(index) || !Number.isSafeInteger(Number(index)))
			)
				throw new Error(t("help.input.indexRequiresZeroBasedInteger"));
			if (near !== undefined && index !== undefined)
				throw new Error(t("help.input.chooseNearOrIndex"));
			if (near !== undefined && !near.trim())
				throw new Error(t("help.input.provideNonEmptyNearText"));
			if (
				!name &&
				address.startsWith("@") &&
				(near !== undefined || index !== undefined)
			)
				throw new Error(t("help.input.cannotDisambiguateAnElementReference"));
			return {
				behavior: spec.plan?.(options) ?? spec.behavior,
				run: (context) =>
					runElementAction(
						context,
						address,
						(root) =>
							resolveElementTarget(root, address, action, targetOptions),
						(element) => spec.run(element, args, options),
					),
			};
		},
	});
}

function clickCommand(name: "click" | "dblclick", description: string) {
	return locatorCommand("click", {
		description,
		usage: t("help.input.sessionNameRefCssNameName", { name }),
		behavior: elementActions.click.behavior,
		plan: elementActions.click.plan,
		args: locatorArgs,
		options: locatorOptions.extend({
			...clickOptions.shape,
			near: z.string().optional(),
		}),
		run: (element, _values, options) =>
			elementActions.click.run(element, options, name === "dblclick"),
	});
}

function keyboardInput(method: "type" | "inserttext", description: string) {
	return parsedPageCommand({
		behavior: inputAction("keyboard"),
		description,
		syntax: "delimited",
		args: z.object({ text: z.string().meta({ literal: true }) }),
		run: ({
			page,
			request,
			executionDeadline,
			signal,
			input: {
				args: { text },
			},
		}) => {
			return handleKeyboard(page, method, text, {
				deadline: executionDeadline,
				signal,
				json: request.json,
			});
		},
	});
}

const targetArg = z.string().trim().min(1);
const targetArgs = z.object({ target: targetArg });
const holdDuration = durationMs
	.refine((value) => Number(value) > 0, {
		error: () => t("help.input.expectedPositiveDuration"),
	})
	.optional()
	.describe(t("help.input.holdDurationInMilliseconds"));
const heldKey = z.object({
	key: z
		.string()
		.min(1)
		.max(64)
		.describe(t("help.input.onePlaywrightKeyNameOrCharacter")),
});
const heldButton = z.object({
	button: z.enum(["left", "middle", "right"]).default("left"),
});
const holdOptions = z.object({
	holdFor: z
		.number()
		.int()
		.min(1)
		.max(MAX_INPUT_HOLD_MS)
		.optional()
		.describe(t("help.input.initialHoldLifetimeInMillisecondsDefault")),
});
export const inputCommands = {
	keydown: parsedPageCommand({
		behavior: inputAction("direct"),
		description: t("help.input.pressKeyAndReturnAnInput"),
		usage: t("help.input.sessionNameKeydownKeyHoldMs"),
		args: heldKey,
		options: holdOptions,
		run: async ({ inputHolds, input }) =>
			jsonResponse(
				await inputHolds.down(
					{ kind: "keyboard", value: input.args.key },
					input.options.holdFor,
				),
			),
	}),
	keyup: parsedPageCommand({
		behavior: inputAction("direct"),
		description: t("help.input.releaseKeyHeldByThisCaller"),
		usage: t("help.input.sessionNameInputHoldIdKeyup"),
		args: heldKey,
		run: async ({ inputHolds, input }) =>
			jsonResponse(
				await inputHolds.up({ kind: "keyboard", value: input.args.key }),
			),
	}),
	input: commandGroup(
		{ description: t("help.input.manageThisCallerSHeldInput") },
		{
			cancel: parsedPageCommand({
				behavior: changePage,
				description: t("help.input.releaseKeysAndMouseButtonsHeld"),
				usage: t("help.input.sessionNameInputHoldIdInput"),
				run: async ({ inputHolds }) => jsonResponse(await inputHolds.cancel()),
			}),
		},
	),
	click: clickCommand("click", t("help.input.clickOneElementMouse")),
	dblclick: clickCommand(
		"dblclick",
		t("help.input.doubleClickOneElementMouse"),
	),
	gesture: commandGroup(
		{
			description: t("help.input.performTouchGesturesOrMouseDrag"),
			usage: t("help.input.sessionNameGestureTapSwipeLong"),
		},
		{
			tap: parsedPageCommand({
				behavior: { effect: "activate", inputUse: "pointer" },
				description: t("help.input.sendNativeTouchTapInSelected"),
				args: targetArgs,
				run: (ctx) =>
					handleTouch(ctx, { kind: "tap", target: ctx.input.args.target }),
			}),
			swipe: parsedPageCommand({
				behavior: inputAction("pointer"),
				description: t("help.input.swipeFromViewportCenterOrTarget"),
				args: z.object({
					direction: z.enum(["left", "right", "up", "down"]),
					target: targetArg.optional(),
				}),
				options: z.object({
					speed: z.enum(["fast", "normal", "slow"]).optional(),
					distance: z
						.string()
						.regex(/^[1-9][0-9]*$/)
						.refine((v) => Number.isSafeInteger(Number(v)))
						.optional()
						.describe(t("help.input.distanceInCssPixelsDefault")),
				}),
				run: (ctx) => {
					const { args, options } = ctx.input;
					return handleTouch(ctx, {
						kind: "swipe",
						...args,
						distance: Number(options.distance ?? 200),
						steps: { slow: 20, normal: 10, fast: 5 }[options.speed ?? "normal"],
					});
				},
			}),
			"long-press": parsedPageCommand({
				behavior: inputAction("pointer"),
				description: t("help.input.holdTouchTarget"),
				args: targetArgs,
				options: z.object({ duration: holdDuration }),
				run: (ctx) =>
					handleTouch(ctx, {
						kind: "long-press",
						target: ctx.input.args.target,
						duration: Number(ctx.input.options.duration ?? 500),
					}),
			}),
			"double-tap": parsedPageCommand({
				behavior: { effect: "activate", inputUse: "pointer" },
				description: t("help.input.tapSameTargetTwiceTouchInput"),
				args: targetArgs,
				run: (ctx) =>
					handleTouch(ctx, {
						kind: "double-tap",
						target: ctx.input.args.target,
					}),
			}),
			drag: parsedPageCommand({
				behavior: inputAction("pointer"),
				description: t("help.input.dragBetweenTwoCssSelectorsOr"),
				args: z.object({ source: targetArg }),
				options: motionOptions.extend({
					to: targetArg.describe(t("help.input.dropTargetCssOrRef")),
				}),
				run: async ({
					target,
					executionDeadline,
					inputHolds,
					input: { args, options },
				}) => {
					const root = target();
					const source = await singleElement(root, args.source);
					const destination = await singleElement(root, options.to);
					await inputHolds.drag(() =>
						dragPointer(
							source,
							destination,
							options,
							browserTimeout(executionDeadline),
						),
					);
					return {
						ok: true,
						data: t("help.input.dragged", {
							source: args.source,
							to: options.to,
						}),
					};
				},
			}),
		},
	),
	mouse: commandGroup(
		{
			description: t("help.input.sendPointerMovementButtonsAndWheel"),
			usage: t("help.input.sessionNameMouseMoveXY"),
		},
		{
			down: parsedPageCommand({
				behavior: inputAction("direct"),
				description: t("help.input.pressMouseButtonAtCurrentPointer"),
				usage: t("help.input.sessionNameMouseDownLeftMiddle"),
				args: heldButton,
				options: holdOptions,
				run: async ({ inputHolds, input }) =>
					jsonResponse(
						await inputHolds.down(
							{ kind: "mouse", value: input.args.button },
							input.options.holdFor,
						),
					),
			}),
			up: parsedPageCommand({
				behavior: inputAction("direct"),
				description: t("help.input.releaseThisCallerSButtonAt"),
				usage: t("help.input.sessionNameInputHoldIdMouse"),
				args: heldButton,
				run: async ({ inputHolds, input }) =>
					jsonResponse(
						await inputHolds.up({ kind: "mouse", value: input.args.button }),
					),
			}),
			move: parsedPageCommand({
				behavior: inputAction("direct"),
				syntax: "delimited",
				description: t("help.input.moveMouseTabViewportCoordinatesIn"),
				args: moveArgs,
				options: motionOptions,
				run: ({ page, inputHolds, executionDeadline, input }) =>
					inputHolds.move(() =>
						movePointer(page, input.args, input.options, executionDeadline),
					),
			}),
			wheel: parsedPageCommand({
				behavior: inputAction("direct"),
				syntax: "delimited",
				description: t("help.input.sendVerticalAndHorizontalWheelDeltas"),
				args: wheelArgs,
				run: ({ page, input, executionDeadline }) =>
					wheelPointer(page, input.args, executionDeadline),
			}),
		},
	),
	hover: parsedPageCommand({
		behavior: elementActions.hover.behavior,
		description: t("help.input.hoverOverCssSelectorOrSnapshot"),
		args: targetArgs,
		options: z.object({ duration: holdDuration }),
		run: (context) => {
			const { args, options } = context.input;
			return runElementAction(
				context,
				args.target,
				(root) => resolveElementTarget(root, args.target),
				(element) =>
					elementActions.hover.run(element, Number(options.duration ?? 0)),
			);
		},
	}),
	fill: locatorCommand("fill", {
		description: t("help.input.replaceOneFieldSContentsAn"),
		usage: t("help.input.sessionNameFillRefCssName"),
		behavior: elementActions.fill.behavior,
		args: locatorArgs.extend({ value: elementActions.fill.value }),
		options: locatorOptions,
		run: (element, values) => elementActions.fill.run(element, values.value),
	}),
	focus: locatorCommand("focus", {
		description: t("help.input.giveAnElementKeyboardFocusWithout"),
		usage: t("help.input.sessionNameFocusRefCssName"),
		behavior: { effect: "change", inputUse: "direct" },
		args: locatorArgs,
		options: locatorOptions,
		run: ({ locator, target, deadline, signal, json }) =>
			handleFocus(locator, target, { deadline, signal, json }),
	}),
	type: locatorCommand("type", {
		description: t("help.input.appendTextAnElementOneCharacter"),
		usage: t("help.input.sessionNameTypeRefCssName"),
		behavior: { effect: "change", inputUse: "keyboard" },
		args: locatorArgs.extend({ text: z.string() }),
		options: locatorOptions.extend({
			clear: z
				.boolean()
				.optional()
				.describe(t("help.input.clearFieldBeforeTyping")),
			delay: durationMs
				.optional()
				.describe(t("help.input.millisecondsBetweenKeystrokes")),
		}),
		run: ({ tabPage, locator, deadline, signal, json }, values, options) => {
			return handleType(tabPage, locator, values.text, {
				clear: options.clear,
				delay: Number(options.delay ?? 0),
				deadline,
				signal,
				json,
			});
		},
	}),
	keyboard: commandGroup(
		{
			description: t("help.input.sendTextElementThatCurrentlyHas"),
			usage: t("help.input.sessionNameKeyboardTypeInserttextText"),
		},
		{
			type: keyboardInput("type", t("help.input.typeTextAtCurrentFocusOne")),
			inserttext: keyboardInput(
				"inserttext",
				t("help.input.insertOneTextValueAtCurrent"),
			),
		},
	),
	check: locatorCommand("check", {
		description: t("help.input.setCheckableControlChecked"),
		usage: t("help.input.sessionNameCheckRefCssName"),
		...elementActions.check,
		args: locatorArgs,
		options: locatorOptions,
	}),
	uncheck: locatorCommand("uncheck", {
		description: t("help.input.setCheckableControlUnchecked"),
		usage: t("help.input.sessionNameUncheckRefCssName"),
		...elementActions.uncheck,
		args: locatorArgs,
		options: locatorOptions,
	}),
	select: locatorCommand("select", {
		description: t("help.input.chooseUniqueOptionsByValueOr"),
		usage: t("help.input.sessionNameSelectRefCssName"),
		behavior: { effect: "change", inputUse: "pointer" },
		args: locatorArgs.extend({ option: z.array(z.string()).min(1) }),
		options: locatorOptions.extend({
			by: z.enum(["value", "label"]).optional(),
		}),
		run: ({ locator }, values, options) =>
			handleSelect(locator, values.option, options.by),
	}),
};
