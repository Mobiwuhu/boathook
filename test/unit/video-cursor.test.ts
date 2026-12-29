import { expect, mock, test } from "bun:test";
import type { Page } from "playwright";
import { attachCursorOverlay } from "../../packages/core/src/artifacts/video-cursor.ts";

test("partial activation finishes in every frame before rolling back the overlay", async () => {
	const pending = Promise.withResolvers<void>();
	const dispose = mock(async () => {});
	const failed = mock(async () => {}).mockRejectedValueOnce(
		new Error("frame failed"),
	);
	const late = mock(async () => {}).mockImplementationOnce(
		() => pending.promise,
	);
	const page = {
		exposeBinding: async () => ({ dispose: async () => {} }),
		addInitScript: async () => ({ dispose }),
		frames: () =>
			[failed, late].map((evaluate) => ({ evaluate, isDetached: () => false })),
		isClosed: () => false,
	} as unknown as Page;
	const start = attachCursorOverlay(page, (run) => run());
	await Bun.sleep(0);
	expect(late).toHaveBeenCalledTimes(1);
	expect(dispose).not.toHaveBeenCalled();
	pending.resolve();
	await expect(start).rejects.toThrow("frame failed");
	expect(dispose).toHaveBeenCalledTimes(1);
	expect(failed).toHaveBeenCalledTimes(2);
	expect(late).toHaveBeenCalledTimes(2);
});

test("cleanup removes the init script before visiting the currently attached frames", async () => {
	const order: string[] = [];
	const frame = (name: string) => ({
		evaluate: async () => {
			order.push(name);
		},
	});
	const detached = {
		evaluate: async () => {
			throw new Error("gone");
		},
		isDetached: () => true,
	};
	let frames = [frame("original"), detached];
	const page = {
		exposeBinding: async () => ({
			dispose: async () => {
				order.push("binding");
			},
		}),
		addInitScript: async () => ({
			dispose: async () => {
				order.push("dispose");
			},
		}),
		frames: () => frames,
		isClosed: () => false,
	} as unknown as Page;
	const overlay = await attachCursorOverlay(page, (run) => run());
	frames = [frame("replacement")];
	await overlay.dispose();
	expect(order).toEqual(["original", "dispose", "replacement", "binding"]);
});
