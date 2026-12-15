import { z } from "incur";
import type { Locator, Page } from "playwright";
import { jsonResponse, type Response } from "../ipc/result.ts";
import { browserTimeout, MAX_TIMEOUT_MS } from "../runtime/timeout.ts";

const finite = z
	.string()
	.refine(
		(value) =>
			/^[+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:e[+-]?[0-9]+)?$/i.test(value) &&
			Number.isFinite(Number(value)),
		"Expected a finite number",
	);
const stepCount = z
	.string()
	.regex(/^[0-9]+$/)
	.refine(
		(value) => Number(value) >= 1 && Number(value) <= 240,
		"Steps must be between 1 and 240",
	);
export const durationMs = z
	.string()
	.regex(/^[0-9]+$/, "Expected a non-negative integer number of milliseconds")
	.refine(
		(value) => Number(value) <= MAX_TIMEOUT_MS,
		"Duration exceeds the supported range",
	);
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
	human: z
		.boolean()
		.optional()
		.describe("Use a reproducible eased movement path"),
	inputMode: z
		.enum(["instant", "smooth", "human"])
		.optional()
		.describe("Motion for this action"),
	steps: stepCount.optional().describe("Number of pointer moves (1-240)"),
	duration: durationMs
		.optional()
		.describe("Target movement duration in milliseconds"),
});
export const clickOptions = motionOptions.extend({
	button: z.enum(["left", "right", "middle", "back", "forward"]).optional(),
	modifiers: z
		.string()
		.refine(
			(value) =>
				value
					.split(/[,+]/)
					.every((key) => modifiers.has(key.trim().toLowerCase())),
			"Use alt, control, meta or shift, separated by commas or plus signs",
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

export function motion(input: MotionInput) {
	if (input.human && input.inputMode)
		throw new Error("Choose either --human or --input-mode.");
	const mode = input.human ? "human" : input.inputMode;
	const duration =
		input.duration === undefined ? undefined : Number(input.duration);
	const steps =
		input.steps === undefined
			? mode === "human" || mode === "smooth"
				? 12
				: duration
					? Math.max(1, Math.min(240, Math.ceil(duration / 16)))
					: undefined
			: Number(input.steps);
	return {
		steps,
		motionDuration:
			duration ?? (mode === "human" || mode === "smooth" ? 160 : undefined),
		eased: mode === "human" ? true : undefined,
	};
}

export function clickInput(input: ClickInput) {
	const keys = input.modifiers
		?.split(/[,+]/)
		.map((key) => modifiers.get(key.trim().toLowerCase()));
	const mods = keys
		? [...new Set(keys.filter((key) => key !== undefined))]
		: undefined;
	return { ...motion(input), button: input.button, modifiers: mods };
}

export function movePointer(
	page: Page,
	args: z.infer<typeof moveArgs>,
	options: MotionInput,
	deadline?: number,
): Promise<Response> {
	const x = Number(args.x),
		y = Number(args.y);
	const timeout = browserTimeout(deadline);
	const movement = { ...motion(options), timeout };
	return page.mouse
		.move(x, y, movement)
		.then(() => jsonResponse({ moved: true, x, y }));
}

export async function wheelPointer(
	page: Page,
	args: z.infer<typeof wheelArgs>,
	deadline?: number,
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
			{ timeout: browserTimeout(deadline) },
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
	timeout: number,
): Promise<void> {
	await source.dragTo(target, { ...motion(options), timeout });
}
