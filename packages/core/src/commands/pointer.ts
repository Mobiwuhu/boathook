import { t } from "@boathook/i18n";
import type { Locator, Page } from "playwright";
import { z } from "zod";
import { checkDriverDeadline, driverOptions } from "../browser/driver.ts";
import { driverMousePosition } from "../browser/operations.ts";
import { jsonResponse, type Response } from "../ipc/result.ts";
import { MAX_TIMEOUT_MS } from "../runtime/timeout.ts";

const finite = z
	.string()
	.refine(
		(value) =>
			/^[+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:e[+-]?[0-9]+)?$/i.test(value) &&
			Number.isFinite(Number(value)),
		{ error: () => t("commands.pointer.expectedFiniteNumber") },
	);
const stepCount = z
	.string()
	.regex(/^[0-9]+$/)
	.refine((value) => Number(value) >= 1 && Number(value) <= 240, {
		error: () => t("commands.pointer.stepsMustBeBetweenAnd"),
	});
export const durationMs = z
	.string()
	.regex(/^[0-9]+$/, {
		error: () =>
			t("commands.pointer.expectedNonNegativeIntegerNumberMilliseconds"),
	})
	.refine((value) => Number(value) <= MAX_TIMEOUT_MS, {
		error: () => t("commands.pointer.durationExceedsSupportedRange"),
	});
const modifiers = new Map<string, "Alt" | "Control" | "Meta" | "Shift">([
	["alt", "Alt"],
	["control", "Control"],
	["ctrl", "Control"],
	["meta", "Meta"],
	["cmd", "Meta"],
	["command", "Meta"],
	["shift", "Shift"],
] as const);

export const motionOptions = z.object({
	steps: stepCount
		.optional()
		.describe(t("commands.pointer.numberPointerMoves")),
});
export const clickOptions = motionOptions.extend({
	button: z.enum(["left", "right", "middle"]).optional(),
	modifiers: z
		.string()
		.refine(
			(value) =>
				value
					.split(/[,+]/)
					.every((key) => modifiers.has(key.trim().toLowerCase())),
			{ error: () => t("commands.pointer.useAltControlMetaOrShift") },
		)
		.optional(),
});
export const moveArgs = z.object({ x: finite, y: finite });
export const wheelArgs = z.object({
	dy: finite.optional(),
	dx: finite.optional(),
});

type MotionInput = z.infer<typeof motionOptions>;
export type ClickInput = z.infer<typeof clickOptions>;

function motion({ steps }: MotionInput) {
	return steps === undefined ? {} : { steps: Number(steps) };
}

export function clickModifiers(input: ClickInput) {
	const keys = input.modifiers
		?.split(/[,+]/)
		.map((key) => modifiers.get(key.trim().toLowerCase()));
	return keys
		? [...new Set(keys.filter((key) => key !== undefined))]
		: undefined;
}
export function clickInput(input: ClickInput) {
	return { ...motion(input), button: input.button };
}

export async function movePointer(
	page: Page,
	args: z.infer<typeof moveArgs>,
	options: MotionInput,
): Promise<Response> {
	const x = Number(args.x),
		y = Number(args.y);
	const { steps = 1 } = motion(options);
	if (steps > 1) {
		// A single driver call with steps keeps sending after cancellation.
		// Use the same interpolation, returning to the page proxy at each point.
		const from = driverMousePosition(page);
		for (let step = 1; step < steps; step++) {
			checkDriverDeadline();
			await page.mouse.move(
				from.x + (x - from.x) * (step / steps),
				from.y + (y - from.y) * (step / steps),
			);
		}
	}
	checkDriverDeadline();
	await page.mouse.move(x, y);
	return jsonResponse({ moved: true, x, y });
}

export async function wheelPointer(
	page: Page,
	args: z.infer<typeof wheelArgs>,
): Promise<Response> {
	const deltaY = Number(args.dy ?? 100),
		deltaX = Number(args.dx ?? 0);
	// Chrome acknowledges wheel input before the compositor delivers it. Let
	// a background tab start rendering, then keep temporary focus through the
	// next paint so an iframe can receive the event before throttling resumes.
	const render = async (paint: boolean) => {
		const ready = await page.waitForFunction(
			(afterPaint) =>
				new Promise<boolean>((done) => {
					requestAnimationFrame(() => {
						if (afterPaint) requestAnimationFrame(() => done(true));
						else done(true);
					});
				}),
			paint,
			driverOptions(),
		);
		await ready.dispose();
	};
	await render(false);
	await page.mouse.wheel(deltaX, deltaY);
	await render(true);
	return jsonResponse({ scrolled: true, deltaX, deltaY });
}

export async function dragPointer(
	source: Locator,
	target: Locator,
	options: MotionInput,
): Promise<void> {
	// The input owner must see the actual release before handing the page over.
	await source.dragTo(target, {
		...motion(options),
		timeout: driverOptions().timeout,
	});
}
