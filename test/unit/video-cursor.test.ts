import { expect, mock, test } from "bun:test";
import { runInNewContext } from "node:vm";
import type { Page } from "playwright";
import { attachCursorTracker } from "../../packages/core/src/artifacts/video-cursor.ts";

test("stopping drains nested-frame coordinates in arrival order and releases frame handles", async () => {
	const viewport = { width: 1440, height: 900, scale: 1 };
	const blocked = Promise.withResolvers<void>();
	const release = mock(async () => {});
	const evaluate = mock(async () => {});
	const main = { evaluate, parentFrame: () => null };
	function child(
		parent: unknown,
		left: number,
		top: number,
		scale: number,
		border: number,
	) {
		return {
			evaluate,
			parentFrame: () => parent,
			async frameElement() {
				return {
					dispose: release,
					async evaluate(fn: (...args: never[]) => unknown, sample: unknown) {
						await blocked.promise;
						return runInNewContext(`(${fn})(host, sample)`, {
							sample,
							host: {
								clientTop: border,
								clientLeft: border,
								offsetWidth: 200,
								offsetHeight: 160,
								getBoundingClientRect: () => ({
									left,
									top,
									width: 200 * scale,
									height: 160 * scale,
								}),
							},
							getComputedStyle: () => ({
								paddingLeft: "2px",
								paddingTop: "2px",
							}),
							window: {},
							innerWidth: viewport.width,
							innerHeight: viewport.height,
							devicePixelRatio: 2,
						});
					},
				};
			},
		};
	}
	const parent = child(main, 380, 220, 0.5, 4);
	const frame = child(parent, 30, 20, 1, 2);
	const unregister = mock(async () => {});
	let receive!: (source: { frame: unknown }, sample: unknown) => Promise<void>;
	const page = {
		frames: () => [main, parent, frame],
		isClosed: () => false,
		async exposeBinding(_name: string, callback: typeof receive) {
			receive = callback;
			return { dispose: unregister };
		},
		async addInitScript() {
			return { dispose: async () => {} };
		},
	} as unknown as Page;
	const tracker = await attachCursorTracker(page);
	expect(evaluate).toHaveBeenCalledTimes(3);
	const sample = {
		x: 100,
		y: 60,
		type: "down",
		viewport: { width: 200, height: 160, scale: 1 },
	};
	const click = receive({ frame }, sample);
	await receive({ frame: main }, { ...sample, x: NaN });
	await receive({ frame: main }, { ...sample, type: "up", viewport });
	const disposing = tracker.dispose();
	await Bun.sleep(0);
	expect(unregister).not.toHaveBeenCalled();
	blocked.resolve();
	await disposing;
	await click;
	await receive({ frame }, sample);
	expect(release).toHaveBeenCalledTimes(2);
	expect(unregister).toHaveBeenCalledTimes(1);
	expect(evaluate).toHaveBeenCalledTimes(6);
	expect(tracker.events.map(({ t, ...rest }) => rest)).toEqual([
		{ type: "down", x: 450, y: 265, viewport },
		{ type: "up", x: 100, y: 60, viewport },
	]);
});
