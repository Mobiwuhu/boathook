import { setTimeout as sleep } from "node:timers/promises";
import { t } from "@boathook/i18n";
import { measure } from "../browser/display.ts";
import { singleElement } from "./../browser/refs.ts";
import { jsonResponse, type Response } from "../ipc/result.ts";
import { browserTimeout } from "../runtime/timeout.ts";
import type { PageInvocation } from "./definitions/definition.ts";

type Touch =
	| { kind: "tap" | "double-tap"; target: string }
	| { kind: "long-press"; target: string; duration: number }
	| {
			kind: "swipe";
			target?: string;
			direction: "left" | "right" | "up" | "down";
			distance: number;
			steps: number;
	  };

async function touchPoint(ctx: PageInvocation, selector?: string) {
	if (!selector) {
		const { visual } = await measure(ctx.page);
		return { x: visual.x + visual.width / 2, y: visual.y + visual.height / 2 };
	}
	const locator = await singleElement(ctx.target(), selector);
	const node = await locator.elementHandle({
		timeout: browserTimeout(ctx.executionDeadline),
	});
	if (!node) throw new Error(t("commands.gesture.touchTargetDisappeared"));
	try {
		// Use the same live node for hit testing and the viewport-relative box.
		// An explicit position also rejects a center point covered by another node.
		await node.scrollIntoViewIfNeeded({
			timeout: browserTimeout(ctx.executionDeadline),
		});
		const position = await node.evaluate((el) => ({
			x: el.clientWidth / 2,
			y: el.clientHeight / 2,
		}));
		await node.click({
			trial: true,
			position,
			timeout: browserTimeout(ctx.executionDeadline),
		});
		const box = await node.boundingBox();
		if (!box) throw new Error(t("commands.gesture.touchTargetHasNoVisibleBox"));
		return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
	} finally {
		await node.dispose().catch(() => {});
	}
}

// Chromium accepts native touch input even when a desktop page advertises
// zero touch points. Never replay a failed touch sequence with the mouse.
export async function handleTouch(
	ctx: PageInvocation,
	action: Touch,
): Promise<Response> {
	const { environment, signal, executionDeadline } = ctx;
	const start = await touchPoint(ctx, action.target);
	const end = { ...start };
	if (action.kind === "swipe") {
		const { direction, distance } = action;
		if (direction === "left" || direction === "right")
			end.x += direction === "left" ? -distance : distance;
		else end.y += direction === "up" ? -distance : distance;
	}
	browserTimeout(executionDeadline);
	await environment.touch({
		start,
		move: action.kind === "swipe" ? { end, steps: action.steps } : undefined,
		hold: action.kind === "long-press" ? action.duration : undefined,
	});
	if (action.kind === "double-tap") {
		await sleep(80, undefined, { signal });
		browserTimeout(executionDeadline);
		await environment.touch({ start });
	}
	return ctx.request.json
		? jsonResponse({ ...action, start, end })
		: {
				ok: true,
				data: t("commands.gesture.touchAt", {
					kind: action.kind,
					x: start.x,
					y: start.y,
				}),
			};
}
