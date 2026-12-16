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
			if (!address?.trim()) throw new Error("Provide a non-empty target.");
			if (exact && !name) throw new Error("--exact requires --name.");
			if (
				index !== undefined &&
				(!/^[0-9]+$/.test(index) || !Number.isSafeInteger(Number(index)))
			)
				throw new Error("--index requires a zero-based integer.");
			if (near !== undefined && index !== undefined)
				throw new Error("Choose --near or --index.");
			if (near !== undefined && !near.trim())
				throw new Error("Provide non-empty --near text.");
			if (
				!name &&
				address.startsWith("@") &&
				(near !== undefined || index !== undefined)
			)
				throw new Error("Cannot disambiguate an element reference.");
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
		usage: `boathook --session NAME ${name} <@ref | CSS | --name NAME [--exact]> [--index N | --near TEXT] [--button BUTTON] [--modifiers KEYS] [--steps N]`,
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
	.refine((value) => Number(value) > 0, "Expected a positive duration")
	.optional()
	.describe("Hold duration in milliseconds");
const heldKey = z.object({
	key: z
		.string()
		.min(1)
		.max(64)
		.describe("One Playwright key name or character"),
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
		.describe(
			"Initial hold lifetime in milliseconds, default 10000 and maximum 30000",
		),
});
export const inputCommands = {
	keydown: parsedPageCommand({
		behavior: inputAction("direct"),
		description: "Press a key and return an input hold ID for this tab",
		usage: "boathook --session NAME keydown <key> [--hold-for MS]",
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
		description: "Release a key held by this caller on the target tab",
		usage: "boathook --session NAME --input-hold ID keyup <key>",
		args: heldKey,
		run: async ({ inputHolds, input }) =>
			jsonResponse(
				await inputHolds.up({ kind: "keyboard", value: input.args.key }),
			),
	}),
	input: commandGroup(
		{ description: "Manage this caller's held input" },
		{
			cancel: parsedPageCommand({
				behavior: changePage,
				description:
					"Release the keys and mouse buttons held by this caller on this tab",
				usage: "boathook --session NAME --input-hold ID input cancel",
				run: async ({ inputHolds }) => jsonResponse(await inputHolds.cancel()),
			}),
		},
	),
	click: clickCommand("click", "Click one element with the mouse"),
	dblclick: clickCommand("dblclick", "Double-click one element with the mouse"),
	gesture: commandGroup(
		{
			description: "Perform touch gestures or a mouse drag",
			usage:
				"boathook --session NAME gesture <tap|swipe|long-press|double-tap|drag>",
		},
		{
			tap: parsedPageCommand({
				behavior: { effect: "activate", inputUse: "pointer" },
				description: "Send a native touch tap in the selected document",
				args: targetArgs,
				run: (ctx) =>
					handleTouch(ctx, { kind: "tap", target: ctx.input.args.target }),
			}),
			swipe: parsedPageCommand({
				behavior: inputAction("pointer"),
				description:
					"Swipe from the viewport center or a target in the selected document",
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
						.describe("Distance in CSS pixels (default 200)"),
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
				description: "Hold a touch on the target",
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
				description: "Tap the same target twice with touch input",
				args: targetArgs,
				run: (ctx) =>
					handleTouch(ctx, {
						kind: "double-tap",
						target: ctx.input.args.target,
					}),
			}),
			drag: parsedPageCommand({
				behavior: inputAction("pointer"),
				description: "Drag between two CSS selectors or snapshot references",
				args: z.object({ source: targetArg }),
				options: motionOptions.extend({
					to: targetArg.describe("Drop target (CSS or @ref)"),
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
					return { ok: true, data: `Dragged ${args.source} to ${options.to}` };
				},
			}),
		},
	),
	mouse: commandGroup(
		{
			description:
				"Send pointer movement, buttons and wheel input in the tab viewport",
			usage:
				"boathook --session NAME mouse move <x> <y> [--steps N]\nboathook --session NAME mouse wheel [dy] [dx]\nboathook --session NAME mouse down [left|middle|right] [--hold-for MS]\nboathook --session NAME --input-hold ID mouse up [left|middle|right]",
		},
		{
			down: parsedPageCommand({
				behavior: inputAction("direct"),
				description:
					"Press a mouse button at the current pointer and return an input hold ID",
				usage:
					"boathook --session NAME mouse down [left|middle|right] [--hold-for MS]",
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
				description: "Release this caller's button at the current pointer",
				usage:
					"boathook --session NAME --input-hold ID mouse up [left|middle|right]",
				args: heldButton,
				run: async ({ inputHolds, input }) =>
					jsonResponse(
						await inputHolds.up({ kind: "mouse", value: input.args.button }),
					),
			}),
			move: parsedPageCommand({
				behavior: inputAction("direct"),
				syntax: "delimited",
				description: "Move the mouse to tab viewport coordinates in CSS pixels",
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
				description: "Send vertical and horizontal wheel deltas at the pointer",
				args: wheelArgs,
				run: ({ page, input, executionDeadline }) =>
					wheelPointer(page, input.args, executionDeadline),
			}),
		},
	),
	hover: parsedPageCommand({
		behavior: elementActions.hover.behavior,
		description: "Hover over a CSS selector or snapshot reference",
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
		description:
			"Replace one field's contents. An empty string clears the field.",
		usage:
			"boathook --session NAME fill <@ref | CSS | --name NAME [--exact]> [--index N] [--] <value>",
		behavior: elementActions.fill.behavior,
		args: locatorArgs.extend({ value: elementActions.fill.value }),
		options: locatorOptions,
		run: (element, values) => elementActions.fill.run(element, values.value),
	}),
	focus: locatorCommand("focus", {
		description: "Give an element keyboard focus without clicking",
		usage:
			"boathook --session NAME focus <@ref | CSS | --name NAME [--exact]> [--index N]",
		behavior: { effect: "change", inputUse: "direct" },
		args: locatorArgs,
		options: locatorOptions,
		run: ({ locator, target, deadline, signal, json }) =>
			handleFocus(locator, target, { deadline, signal, json }),
	}),
	type: locatorCommand("type", {
		description: "Append text to an element one character at a time",
		usage:
			"boathook --session NAME type <@ref | CSS | --name NAME [--exact]> [--index N] [--clear] [--delay MS] [--] <text>",
		behavior: { effect: "change", inputUse: "keyboard" },
		args: locatorArgs.extend({ text: z.string() }),
		options: locatorOptions.extend({
			clear: z.boolean().optional().describe("Clear the field before typing"),
			delay: durationMs.optional().describe("Milliseconds between keystrokes"),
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
			description: "Send text to the element that currently has keyboard focus",
			usage: "boathook --session NAME keyboard <type|inserttext> <text>",
		},
		{
			type: keyboardInput(
				"type",
				"Type text at the current focus one character at a time",
			),
			inserttext: keyboardInput(
				"inserttext",
				"Insert one text value at the current focus without key events",
			),
		},
	),
	check: locatorCommand("check", {
		description: "Set a checkable control to checked",
		usage:
			"boathook --session NAME check <@ref | CSS | --name NAME [--exact]> [--index N]",
		...elementActions.check,
		args: locatorArgs,
		options: locatorOptions,
	}),
	uncheck: locatorCommand("uncheck", {
		description: "Set a checkable control to unchecked",
		usage:
			"boathook --session NAME uncheck <@ref | CSS | --name NAME [--exact]> [--index N]",
		...elementActions.uncheck,
		args: locatorArgs,
		options: locatorOptions,
	}),
	select: locatorCommand("select", {
		description: "Choose unique options by value or exact label",
		usage:
			"boathook --session NAME select <@ref | CSS | --name NAME [--exact]> [--index N] [--by value|label] [--] <option...>",
		behavior: { effect: "change", inputUse: "pointer" },
		args: locatorArgs.extend({ option: z.array(z.string()).min(1) }),
		options: locatorOptions.extend({
			by: z.enum(["value", "label"]).optional(),
		}),
		run: ({ locator }, values, options) =>
			handleSelect(locator, values.option, options.by),
	}),
};
