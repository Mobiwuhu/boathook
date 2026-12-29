import { randomUUID } from "node:crypto";
import type { Disposable, Frame, Page } from "playwright";

export type CursorEvent = {
	t: number;
	type: "move" | "down" | "up";
	x: number;
	y: number;
	viewport: { width: number; height: number; scale: number };
};

type Sample = Omit<CursorEvent, "t">;

// Runs in the main world, where Patchright installs the exposed function.
function listen(name: string) {
	const globals = window as unknown as Record<string, unknown>;
	const key = `${name}Stop`;
	if (globals[key]) return;
	const controller = new AbortController();
	let timer: number | undefined;
	let last = -Infinity;
	let pending: PointerEvent | undefined;
	function send(type: Sample["type"], event: PointerEvent) {
		const emit = globals[name];
		if (typeof emit !== "function") return;
		const view = window.visualViewport;
		void emit({
			type,
			x: event.clientX - (view?.offsetLeft ?? 0),
			y: event.clientY - (view?.offsetTop ?? 0),
			viewport: {
				width: view?.width ?? innerWidth,
				height: view?.height ?? innerHeight,
				scale: view?.scale ?? 1,
			},
		}).catch(() => {});
	}
	function flush() {
		window.clearTimeout(timer);
		timer = undefined;
		if (!pending) return;
		last = performance.now();
		send("move", pending);
		pending = undefined;
	}
	function pointer(event: PointerEvent) {
		if (event.type !== "pointermove") {
			flush();
			send(event.type === "pointerdown" ? "down" : "up", event);
			return;
		}
		pending = event;
		const delay = last + 1000 / 60 - performance.now();
		if (delay <= 0) flush();
		else timer ??= window.setTimeout(flush, delay);
	}
	for (const type of ["pointermove", "pointerdown", "pointerup"] as const)
		window.addEventListener(type, pointer, {
			capture: true,
			passive: true,
			signal: controller.signal,
		});
	globals[key] = () => {
		controller.abort();
		delete globals[key];
		flush();
	};
}

// Frame elements live in the parent document, including for cross-origin
// frames. Include the border, padding and scale of each containing frame.
async function toMain(frame: Frame, sample: Sample): Promise<Sample> {
	const parent = frame.parentFrame();
	if (!parent) return sample;
	const element = await frame.frameElement();
	let point: Omit<Sample, "type">;
	try {
		point = await element.evaluate((node, { x, y }) => {
			const host = node as HTMLIFrameElement;
			const rect = host.getBoundingClientRect();
			const style = getComputedStyle(host);
			const left = host.clientLeft + Number.parseFloat(style.paddingLeft);
			const top = host.clientTop + Number.parseFloat(style.paddingTop);
			const view = window.visualViewport;
			return {
				x:
					rect.left +
					((x + left) * rect.width) / host.offsetWidth -
					(view?.offsetLeft ?? 0),
				y:
					rect.top +
					((y + top) * rect.height) / host.offsetHeight -
					(view?.offsetTop ?? 0),
				viewport: {
					width: view?.width ?? innerWidth,
					height: view?.height ?? innerHeight,
					scale: view?.scale ?? 1,
				},
			};
		}, sample);
	} finally {
		await element.dispose();
	}
	return toMain(parent, { ...point, type: sample.type });
}

function stop(name: string) {
	const remove = (window as unknown as Record<string, unknown>)[`${name}Stop`];
	if (typeof remove === "function") remove();
}

export type VideoLifecycle = <T>(run: () => Promise<T>) => Promise<T>;

export async function attachCursorTracker(
	page: Page,
	lifecycle: VideoLifecycle = (run) => run(),
	signal?: AbortSignal,
) {
	const events: CursorEvent[] = [];
	const name = `__boathookCursor_${randomUUID().replaceAll("-", "")}`;
	const start = performance.now();
	let init: Disposable | undefined;
	let binding: Disposable | undefined;
	let stopped = false;
	const pending = new Set<Promise<Sample>>();
	const register = () =>
		page.exposeBinding(name, async ({ frame }, sample?: Sample) => {
			if (stopped || !sample?.viewport) return;
			const { type, x, y, viewport } = sample;
			if (
				!(type === "move" || type === "down" || type === "up") ||
				!Number.isFinite(x) ||
				!Number.isFinite(y) ||
				![viewport.width, viewport.height, viewport.scale].every(
					(n) => Number.isFinite(n) && n > 0,
				)
			)
				return;
			const t = performance.now() - start;
			const mapping = toMain(frame, { type, x, y, viewport });
			pending.add(mapping);
			const point = await mapping.catch(() => undefined);
			pending.delete(mapping);
			if (point && Number.isFinite(point.x) && Number.isFinite(point.y))
				events.push({ ...point, t });
		});
	// Removing listeners needs a live browser scope even when the command was cancelled.
	const dispose = () => lifecycle(remove);
	async function remove() {
		if (stopped) return;
		try {
			await init?.dispose().catch(() => {});
			if (init && !page.isClosed()) {
				await Promise.allSettled(
					page
						.frames()
						.map((frame) =>
							frame.evaluate(stop, name, { isolatedContext: false }),
						),
				);
			}
		} finally {
			stopped = true;
			// A child-frame click may still be resolving when the user stops recording.
			await Promise.allSettled(pending);
			await binding?.dispose().catch(() => {});
			events.sort((a, b) => a.t - b.t);
		}
	}
	try {
		binding = await lifecycle(register);
		signal?.throwIfAborted();
		init = await lifecycle(() => page.addInitScript(listen, name));
		signal?.throwIfAborted();
		await Promise.all(
			page.frames().map((frame) =>
				frame
					.evaluate(listen, name, { isolatedContext: false })
					.catch((error) => {
						if (!frame.isDetached()) throw error;
					}),
			),
		);
		signal?.throwIfAborted();
		return { events, dispose };
	} catch (error) {
		await dispose();
		throw error;
	}
}
