import { setTimeout as sleep } from "node:timers/promises";
import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import type { CDPSession } from "playwright";
import { driverCall, rollbackSignal } from "../runtime/timeout.ts";

type Point = { x: number; y: number };
export type TouchContact = {
	start: Point;
	move?: { end: Point; steps: number };
	hold?: number;
};

// Keep the last release inside the owning page. Once an operation has been
// cancelled its general-purpose browser objects cannot send new CDP commands.
export async function touchContact(
	client: CDPSession,
	{ start, move, hold }: TouchContact,
	signal?: AbortSignal,
) {
	signal?.throwIfAborted();
	try {
		await driverCall(signal, () =>
			client.send("Input.dispatchTouchEvent", {
				type: "touchStart",
				touchPoints: [start],
			}),
		);
		if (move) {
			for (let i = 1; i <= move.steps; i++) {
				signal?.throwIfAborted();
				const fraction = i / move.steps;
				const x = start.x + (move.end.x - start.x) * fraction;
				const y = start.y + (move.end.y - start.y) * fraction;
				await driverCall(signal, () =>
					client.send("Input.dispatchTouchEvent", {
						type: "touchMove",
						touchPoints: [{ x, y }],
					}),
				);
			}
		}
		if (hold) await sleep(hold, undefined, { signal });
		signal?.throwIfAborted();
		await driverCall(signal, () =>
			client.send("Input.dispatchTouchEvent", {
				type: "touchEnd",
				touchPoints: [],
			}),
		);
	} catch (error) {
		try {
			await driverCall(rollbackSignal(), () =>
				client.send("Input.dispatchTouchEvent", {
					type: "touchCancel",
					touchPoints: [],
				}),
			);
		} catch (cleanup) {
			throw new CommandError(
				"INPUT_CLEANUP_FAILED",
				t("browser.touch.touchCancellationFailedReopenTabCause", {
					value: String(error),
					value2: String(cleanup),
				}),
			);
		}
		throw error;
	}
}
