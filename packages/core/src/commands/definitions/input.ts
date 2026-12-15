import { parseCommandInput } from "@boathook/plugin-sdk";
import { type Parser, z } from "incur";
import type { Locator, Page } from "playwright";
import { type InputUse, MAX_INPUT_HOLD_MS } from "../../browser/input-holds.ts";
import type { DocumentRoot } from "../../browser/tabs.ts";
import { jsonResponse, type Response } from "../../ipc/result.ts";
import { browserTimeout } from "../../runtime/timeout.ts";
import { handleClick } from "../click.ts";
import { singleElement } from "../dom-read.ts";
import { handleFill } from "../fill.ts";
import { handleTouch } from "../gesture.ts";
import { handleHover } from "../hover.ts";
import {
	handleCheck,
	handleFocus,
	handleKeyboard,
	handleType,
} from "../keyboard.ts";
import {
	type Action,
	locatorAction,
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
	argvPageCommand,
	invalidArguments,
	optionFlags,
	type PageCommand,
	type PageInvocation,
	parsedPageCommand,
	positionals,
	sessionCommandGroup,
} from "./definition.ts";

const locatorOptions = z.object({
	name: z.string().min(1).optional(),
	selector: z.string().min(1).optional(),
	exact: z.boolean().optional(),
	index: z.string().optional(),
});
const locatorInputs: Record<Action, InputUse> = {
	click: "pointer",
	check: "pointer",
	uncheck: "pointer",
	select: "pointer",
	fill: "keyboard",
	type: "keyboard",
	focus: "direct",
};

function locatorCommand<O extends z.ZodObject>(
	action: Action,
	spec: {
		description: string;
		usage: string;
		args: z.ZodObject;
		options: O;
		run: (input: {
			page: DocumentRoot;
			tabPage: Page;
			deadline?: number;
			signal?: AbortSignal;
			locator: Locator;
			target: string;
			values: string[];
			options: Parser.parse.ReturnType<undefined, O>["options"];
			json: boolean;
			openLinkedTab?: PageInvocation["openLinkedTab"];
		}) => Promise<Response>;
		exclusive?: (
			options: Parser.parse.ReturnType<undefined, O>["options"],
		) => boolean;
	},
): PageCommand {
	const effect = action === "click" ? "activate" : "change";
	return {
		scope: "page",
		effect,
		syntax: "locator",
		description: spec.description,
		usage: spec.usage,
		args: spec.args,
		options: optionFlags(spec.options),
		prepare(_name, argv) {
			const end = argv.indexOf("--");
			if (end < 0) return invalidArguments("Missing target operands.");
			try {
				const { options } = parseCommandInput<undefined, O>(
					argv.slice(0, end),
					undefined,
					spec.options,
				);
				const { name, selector, exact, index, near } = options as TargetOptions;
				const values = argv.slice(end + 1);
				const address = name ?? selector ?? values.shift();
				if (!address?.trim())
					return invalidArguments("Provide a non-empty target.");
				if (exact && !name) return invalidArguments("--exact requires --name.");
				if (
					index !== undefined &&
					(!/^[0-9]+$/.test(index) || !Number.isSafeInteger(Number(index)))
				)
					return invalidArguments("--index requires a zero-based integer.");
				if (near !== undefined && !near.trim())
					return invalidArguments("Provide non-empty --near text.");
				if (
					!name &&
					address.startsWith("@") &&
					(near !== undefined || index !== undefined)
				)
					return invalidArguments("Cannot disambiguate an element reference.");
				return {
					ok: true,
					exclusive: spec.exclusive?.(options),
					behavior: {
						effect,
						inputUse:
							"modifiers" in options && options.modifiers !== undefined
								? "unheld"
								: locatorInputs[action],
					},
					run: ({
						openLinkedTab,
						target,
						page: tabPage,
						request,
						executionDeadline,
						signal,
					}) => {
						const page = target();
						return locatorAction(page, action, address, options, (locator) =>
							spec.run({
								deadline: executionDeadline,
								signal,
								page,
								tabPage,
								locator,
								target: address,
								values,
								options,
								json: !!request.json,
								openLinkedTab,
							}),
						);
					},
				};
			} catch (err) {
				return invalidArguments(
					err instanceof Error ? err.message : String(err),
				);
			}
		},
	};
}

function keyboardInput(method: "type" | "inserttext", description: string) {
	return argvPageCommand({
		inputUse: "keyboard",
		effect: "change",
		description,
		syntax: "expression",
		args: positionals("text"),
		run: ({ page, request, executionDeadline, signal }) => {
			const [text] = request.args;
			if (text === undefined || request.args.length !== 1)
				return invalidArguments("Provide one text argument.");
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
		inputUse: "direct",
		effect: "change",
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
		inputUse: "direct",
		effect: "change",
		description: "Release a key held by this caller on the target tab",
		usage: "boathook --session NAME --input-hold ID keyup <key>",
		args: heldKey,
		run: async ({ inputHolds, input }) =>
			jsonResponse(
				await inputHolds.up({ kind: "keyboard", value: input.args.key }),
			),
	}),
	input: sessionCommandGroup(
		{ description: "Manage this caller's held input" },
		{
			cancel: parsedPageCommand({
				effect: "change",
				description:
					"Release the keys and mouse buttons held by this caller on this tab",
				usage: "boathook --session NAME --input-hold ID input cancel",
				run: async ({ inputHolds }) => jsonResponse(await inputHolds.cancel()),
			}),
		},
	),
	click: locatorCommand("click", {
		description: "Click one element or open its link in a new tab",
		usage:
			"boathook --session NAME click <@ref | CSS | --name NAME [--exact] | --selector CSS> [--index N | --near TEXT] [--button BUTTON] [--modifiers KEYS] [--new-tab] [--human | --input-mode MODE] [--steps N] [--duration MS]",
		args: positionals("ref?"),
		options: locatorOptions.extend({
			...clickOptions.shape,
			near: z.string().optional(),
			newTab: z.boolean().optional(),
		}),
		exclusive: (options) => {
			if (!options.newTab) return false;
			if (
				options.button !== undefined ||
				options.modifiers !== undefined ||
				options.human ||
				options.inputMode ||
				options.steps !== undefined ||
				options.duration !== undefined
			)
				throw new Error(
					"--new-tab opens the URL directly. Use it without button, modifier or movement options.",
				);
			return true;
		},
		run: ({ page, locator, target, options, deadline, openLinkedTab }) => {
			if (options.newTab && !openLinkedTab)
				throw new Error("Opening a linked tab requires a managed page.");
			return handleClick(page, locator, target, {
				near: options.near,
				deadline,
				input: options,
				openLinkedTab: options.newTab ? openLinkedTab : undefined,
			});
		},
	}),
	dblclick: locatorCommand("click", {
		description: "Double-click one element with the mouse",
		usage:
			"boathook --session NAME dblclick <@ref | CSS | --name NAME [--exact] | --selector CSS> [--index N | --near TEXT] [--button BUTTON] [--modifiers KEYS] [--human | --input-mode MODE] [--steps N] [--duration MS]",
		args: positionals("ref?"),
		options: locatorOptions.extend({
			...clickOptions.shape,
			near: z.string().optional(),
		}),
		run: ({ page, locator, target, options, deadline }) =>
			handleClick(page, locator, target, {
				near: options.near,
				deadline,
				input: options,
				double: true,
			}),
	}),
	tap: parsedPageCommand({
		inputUse: "pointer",
		description: "Send a native touch tap in the selected document",
		effect: "activate",
		args: targetArgs,
		run: (ctx) =>
			handleTouch(ctx, { kind: "tap", target: ctx.input.args.target }),
	}),
	gesture: sessionCommandGroup(
		{
			description: "Perform touch gestures or a mouse drag",
			usage:
				"boathook --session NAME gesture <swipe|long-press|double-tap|drag>",
		},
		{
			swipe: parsedPageCommand({
				inputUse: "pointer",
				description:
					"Swipe from the viewport center or a target in the selected document",
				effect: "change",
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
				inputUse: "pointer",
				description: "Hold a touch on the target",
				effect: "change",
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
				inputUse: "pointer",
				description: "Tap the same target twice with touch input",
				effect: "activate",
				args: targetArgs,
				run: (ctx) =>
					handleTouch(ctx, {
						kind: "double-tap",
						target: ctx.input.args.target,
					}),
			}),
			drag: parsedPageCommand({
				inputUse: "pointer",
				effect: "change",
				description: "Drag between two CSS selectors or snapshot references",
				args: z.object({ source: targetArg }),
				options: motionOptions.extend({
					to: targetArg.describe("Drop target (CSS or @ref)"),
				}),
				run: async ({
					target,
					executionDeadline,
					input: { args, options },
				}) => {
					const root = target();
					const source = await singleElement(root, args.source);
					const destination = await singleElement(root, options.to);
					await dragPointer(
						source,
						destination,
						options,
						browserTimeout(executionDeadline),
					);
					return { ok: true, data: `Dragged ${args.source} to ${options.to}` };
				},
			}),
		},
	),
	mouse: sessionCommandGroup(
		{
			description:
				"Send pointer movement, buttons and wheel input in the tab viewport",
			usage:
				"boathook --session NAME mouse move <x> <y> [--steps N] [--duration MS] [--human | --input-mode MODE]\nboathook --session NAME mouse wheel [dy] [dx]\nboathook --session NAME mouse down [left|middle|right] [--hold-for MS]\nboathook --session NAME --input-hold ID mouse up [left|middle|right]",
		},
		{
			down: parsedPageCommand({
				inputUse: "direct",
				effect: "change",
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
				inputUse: "direct",
				effect: "change",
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
				syntax: "delimited",
				inputUse: "direct",
				effect: "change",
				description: "Move the mouse to tab viewport coordinates in CSS pixels",
				args: moveArgs,
				options: motionOptions,
				run: ({ page, executionDeadline, input }) =>
					movePointer(page, input.args, input.options, executionDeadline),
			}),
			wheel: parsedPageCommand({
				syntax: "delimited",
				inputUse: "direct",
				effect: "change",
				description: "Send vertical and horizontal wheel deltas at the pointer",
				args: wheelArgs,
				run: ({ page, input, executionDeadline }) =>
					wheelPointer(page, input.args, executionDeadline),
			}),
		},
	),
	hover: parsedPageCommand({
		inputUse: "pointer",
		effect: "change",
		description: "Hover over a CSS selector or snapshot reference",
		args: targetArgs,
		options: z.object({ duration: holdDuration }),
		run: ({ target, executionDeadline, signal, input: { args, options } }) =>
			locatorAction(target(), "click", args.target, {}, (locator) =>
				handleHover(
					locator,
					args.target,
					executionDeadline,
					Number(options.duration ?? 0),
					signal,
				),
			),
	}),
	fill: locatorCommand("fill", {
		description:
			"Replace one field's contents. An empty string clears the field.",
		usage:
			"boathook --session NAME fill <@ref | CSS | --name NAME [--exact] | --selector CSS> [--index N] [--] <value>",
		args: positionals("ref?", "value"),
		options: locatorOptions,
		run: ({ locator, values, json }) =>
			handleFill(locator, values[0] as string, json),
	}),
	focus: locatorCommand("focus", {
		description: "Give an element keyboard focus without clicking",
		usage:
			"boathook --session NAME focus <@ref | CSS | --name NAME [--exact] | --selector CSS> [--index N]",
		args: positionals("ref?"),
		options: locatorOptions,
		run: ({ locator, target, deadline, signal, json }) =>
			handleFocus(locator, target, { deadline, signal, json }),
	}),
	type: locatorCommand("type", {
		description: "Append text to an element one character at a time",
		usage:
			"boathook --session NAME type <@ref | CSS | --name NAME [--exact] | --selector CSS> [--index N] [--clear] [--delay MS] [--] <text>",
		args: positionals("ref?", "text"),
		options: locatorOptions.extend({
			clear: z.boolean().optional().describe("Clear the field before typing"),
			delay: durationMs.optional().describe("Milliseconds between keystrokes"),
		}),
		run: ({ tabPage, locator, values, options, deadline, signal, json }) => {
			return handleType(tabPage, locator, values[0] as string, {
				clear: options.clear,
				delay: Number(options.delay ?? 0),
				deadline,
				signal,
				json,
			});
		},
	}),
	keyboard: sessionCommandGroup(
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
			"boathook --session NAME check <@ref | CSS | --name NAME [--exact] | --selector CSS> [--index N]",
		args: positionals("ref?"),
		options: locatorOptions,
		run: ({ locator, deadline, signal, json }) =>
			handleCheck(locator, true, { deadline, signal, json }),
	}),
	uncheck: locatorCommand("uncheck", {
		description: "Set a checkable control to unchecked",
		usage:
			"boathook --session NAME uncheck <@ref | CSS | --name NAME [--exact] | --selector CSS> [--index N]",
		args: positionals("ref?"),
		options: locatorOptions,
		run: ({ locator, deadline, signal, json }) =>
			handleCheck(locator, false, { deadline, signal, json }),
	}),
	select: locatorCommand("select", {
		description: "Choose unique options by value or exact label",
		usage:
			"boathook --session NAME select <@ref | CSS | --name NAME [--exact] | --selector CSS> [--index N] [--by value|label] [--] <option...>",
		args: positionals("ref?", "option+"),
		options: locatorOptions.extend({
			by: z.enum(["value", "label"]).optional(),
		}),
		run: ({ locator, values, options }) =>
			handleSelect(locator, values, options.by),
	}),
};
