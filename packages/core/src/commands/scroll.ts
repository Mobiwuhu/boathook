import { resolveLocator } from "../browser/refs.ts";
import type { DocumentRoot } from "../browser/tabs.ts";
import { jsonResponse, type Response } from "../ipc/result.ts";
import { browserTimeout } from "../runtime/timeout.ts";

const directions = {
	up: [0, -1],
	down: [0, 1],
	left: [-1, 0],
	right: [1, 0],
} as const;

type ScrollOperation =
	| { kind: "relative"; horizontal: number; vertical: number; amount?: number }
	| { kind: "top" | "bottom" }
	| { kind: "coordinates"; x: number; y: number };

export function parseScroll(
	target?: string,
	distanceOrY?: string,
	selector?: string,
): ScrollOperation {
	const direction = target ?? "down";
	if (Object.hasOwn(directions, direction)) {
		const [horizontal, vertical] =
			directions[direction as keyof typeof directions];
		let amount: number | undefined;
		if (distanceOrY !== undefined) {
			amount = Number(distanceOrY);
			if (!distanceOrY.trim() || !Number.isFinite(amount) || amount < 0)
				throw new Error(
					"Scroll distance must be a finite, non-negative number of CSS pixels.",
				);
		} else if (
			target === undefined ||
			horizontal !== 0 ||
			selector !== undefined
		) {
			amount = 300;
		}
		return { kind: "relative", horizontal, vertical, amount };
	}
	if (target?.startsWith("@"))
		throw new Error(
			"Use scrollintoview TARGET to scroll an element into view.",
		);
	if (selector !== undefined)
		throw new Error(
			"--selector requires a direction (up, down, left or right).",
		);
	if (target === "top" || target === "bottom") {
		if (distanceOrY !== undefined)
			throw new Error("Scroll top and bottom take no distance.");
		return { kind: target };
	}
	const x = Number(target);
	const y = Number(distanceOrY);
	if (
		!target?.trim() ||
		!distanceOrY?.trim() ||
		!Number.isFinite(x) ||
		!Number.isFinite(y)
	)
		throw new Error(
			"Provide a scroll direction, top, bottom, or two finite coordinates.",
		);
	return { kind: "coordinates", x, y };
}

function scrollAndMeasure(
	element: Element,
	{
		operation,
		useDocument,
	}: { operation: ScrollOperation; useDocument: boolean },
) {
	const root = document.scrollingElement ?? document.documentElement;
	const surface = useDocument ? root : element;
	const style = getComputedStyle(surface);
	const xBefore = surface.scrollLeft;
	const yBefore = surface.scrollTop;
	// CSS scroll offsets on reversed axes are negative from the scroll origin.
	const layoutHorizontal = style.writingMode === "horizontal-tb";
	const inlineReversed =
		(style.direction === "rtl") !== (style.writingMode === "sideways-lr");
	const blockReversed = style.writingMode.endsWith("-rl");
	const flexRowReversed =
		style.display.includes("flex") && style.flexDirection === "row-reverse";
	const flexColumnReversed =
		style.display.includes("flex") && style.flexDirection === "column-reverse";
	const inlineNegative = inlineReversed !== flexRowReversed;
	const blockNegative = blockReversed !== flexColumnReversed;
	const xNegative = layoutHorizontal ? inlineNegative : blockNegative;
	const yNegative = layoutHorizontal ? blockNegative : inlineNegative;
	const span = (size: number, client: number, overflow: string) =>
		surface === root || ["auto", "scroll", "hidden"].includes(overflow)
			? Math.max(0, size - client)
			: 0;
	const width = span(surface.scrollWidth, surface.clientWidth, style.overflowX);
	const height = span(
		surface.scrollHeight,
		surface.clientHeight,
		style.overflowY,
	);
	const xMin = xNegative ? -width : 0;
	const xMax = xNegative ? 0 : width;
	const yMin = yNegative ? -height : 0;
	const yMax = yNegative ? 0 : height;
	let left = 0;
	let top = 0;
	if (operation.kind === "relative") {
		const amount =
			operation.amount ?? window.visualViewport?.height ?? innerHeight;
		left = xBefore + operation.horizontal * amount;
		top = yBefore + operation.vertical * amount;
	} else if (operation.kind === "bottom") {
		top = yMax;
	} else if (operation.kind === "coordinates") {
		({ x: left, y: top } = operation);
	}
	// An instant scroll reports the position Chrome actually reached, even on smooth pages.
	surface.scrollTo({ left, top, behavior: "instant" });
	const xAfter = surface.scrollLeft;
	const yAfter = surface.scrollTop;
	const x = xAfter - xBefore;
	const y = yAfter - yBefore;
	const atBoundary =
		operation.kind === "relative"
			? (operation.horizontal > 0 && xAfter >= xMax) ||
				(operation.horizontal < 0 && xAfter <= xMin) ||
				(operation.vertical > 0 && yAfter >= yMax) ||
				(operation.vertical < 0 && yAfter <= yMin)
			: xAfter <= xMin || xAfter >= xMax || yAfter <= yMin || yAfter >= yMax;
	return { scrolled: x !== 0 || y !== 0, x, y, atBoundary };
}

export async function handleScroll(
	page: DocumentRoot,
	operation: ScrollOperation,
	{
		selector,
		deadline,
		json,
	}: { selector?: string; deadline?: number; json?: boolean } = {},
): Promise<Response> {
	const target = resolveLocator(page, selector ?? ":root");
	if ("error" in target)
		return { ok: false, code: "STALE_REF", error: target.error };
	const movement = await target.locator.evaluate(
		scrollAndMeasure,
		{ operation, useDocument: selector === undefined },
		{ timeout: browserTimeout(deadline) },
	);
	if (json) return jsonResponse(movement);
	const edge = movement.atBoundary ? " (at boundary)" : "";
	return {
		ok: true,
		data: `Scrolled ${movement.x}px horizontally, ${movement.y}px vertically${edge}`,
	};
}

export async function handleScrollIntoView(
	page: DocumentRoot,
	target: string,
	{ deadline, json }: { deadline?: number; json?: boolean } = {},
): Promise<Response> {
	const resolved = resolveLocator(page, target);
	if ("error" in resolved)
		return { ok: false, code: "STALE_REF", error: resolved.error };
	await resolved.locator.scrollIntoViewIfNeeded({
		timeout: browserTimeout(deadline),
	});
	return json
		? jsonResponse({ scrolled: target })
		: { ok: true, data: `Scrolled ${target} into view` };
}
