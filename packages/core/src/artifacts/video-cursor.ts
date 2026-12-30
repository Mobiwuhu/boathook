import { randomUUID } from "node:crypto";
import type { Frame, Page } from "playwright";

// Serialized by the driver. Each document paints its own mouse events, so the
// compositor handles iframe offsets, transforms, clipping and capture scaling.
function install(name: string) {
	// The init script can race activation of an already attached frame.
	window.dispatchEvent(new Event(name));
	const controller = new AbortController();
	const options = { capture: true, passive: true, signal: controller.signal };
	const host = document.createElement("div");
	host.dataset.boathookCursor = "";
	host.inert = true;
	host.setAttribute("aria-hidden", "true");
	host.style.cssText = /* i18n-technical: Cursor overlay CSS */ `
		all: initial !important;
		position: fixed !important;
		inset: 0 !important;
		pointer-events: none !important;
		z-index: 2147483647 !important;
		contain: strict !important;
	`;
	const root = host.attachShadow({ mode: "closed" });
	const pointer = document.createElement("div");
	pointer.style.cssText = /* i18n-technical: Pointer CSS */ `
		position: absolute; top: 0; left: 0; box-sizing: content-box;
		width: 16px; height: 16px; margin: -10px;
		border: 2px solid #ffffff; border-radius: 50%;
		background: #ff3b30; box-shadow: 0 2px 5px #00000059;
	`;
	root.append(pointer);

	let lastPoint: { x: number; y: number; nextSample: number } | undefined;

	function hide() {
		host.remove();
		root.replaceChildren(pointer);
		lastPoint = undefined;
	}

	function trail(x: number, y: number) {
		const dot = document.createElement("div");
		dot.style.cssText = /* i18n-technical: Pointer trail CSS */ `
			position: absolute; left: ${x}px; top: ${y}px;
			margin: -5px; width: 10px; height: 10px;
			border-radius: 50%; background: #ff3b30; opacity: 0;
		`;
		root.prepend(dot);
		const fade = dot.animate(
			{ transform: ["scale(1)", "scale(0.35)"], opacity: [0.55, 0] },
			{ duration: 360, easing: "ease-out" },
		);
		fade.onfinish = fade.oncancel = () => dot.remove();
	}

	function paint(event: PointerEvent) {
		if (!event.isTrusted || event.pointerType !== "mouse") return;
		if (event.type === "pointerout") {
			// Chrome may retarget a scaled viewport hit test to an iframe without
			// moving the mouse. The child claims the pointer on its first real event.
			if (!event.relatedTarget) hide();
			return;
		}
		if (!host.isConnected) {
			document.documentElement?.append(host);
			const claim = (window as unknown as Record<string, unknown>)[name];
			if (typeof claim === "function") void claim().catch(() => {});
		}
		const { clientX: x, clientY: y } = event;
		const scale = event.buttons ? 1.18 : 1;
		pointer.style.transform = `translate(${x}px,${y}px) scale(${scale})`;
		if (event.type === "pointermove") {
			const now = performance.now();
			if (!lastPoint) {
				lastPoint = { x, y, nextSample: 0 };
			} else if (
				now >= lastPoint.nextSample &&
				Math.hypot(x - lastPoint.x, y - lastPoint.y) >= 6
			) {
				trail(lastPoint.x, lastPoint.y);
				lastPoint = { x, y, nextSample: now + 30 };
			}
			return;
		}
		if (event.type !== "pointerdown") return;
		const ring = document.createElement("div");
		ring.style.cssText = /* i18n-technical: Click ripple CSS */ `
			position: absolute; left: ${x}px; top: ${y}px;
			margin: -36px; width: 72px; height: 72px; box-sizing: border-box;
			border: 3px solid #ff3b30; border-radius: 50%; background: #ff3b3048;
			opacity: 0;
		`;
		root.prepend(ring);
		const ripple = ring.animate(
			{ transform: ["scale(0.28)", "scale(1)"], opacity: [0.92, 0] },
			{ duration: 500, easing: "ease-out" },
		);
		ripple.onfinish = ripple.oncancel = () => ring.remove();
	}
	for (const type of [
		"pointermove",
		"pointerdown",
		"pointerup",
		"pointerout",
	] as const)
		window.addEventListener(type, paint, options);
	window.addEventListener(`${name}-hide`, hide, options);
	window.addEventListener(
		name,
		() => {
			controller.abort();
			hide();
		},
		options,
	);
}

function dispatch(event: string) {
	window.dispatchEvent(new Event(event));
}

export type VideoLifecycle = <T>(run: () => Promise<T>) => Promise<T>;

export async function attachCursorOverlay(
	page: Page,
	lifecycle: VideoLifecycle,
	signal?: AbortSignal,
) {
	const name = `__boathookCursor_${randomUUID()}`;
	// CDP can deliver a move directly to an out-of-process frame without
	// sending pointerout to the old document. Only a new owner calls the binding.
	let active: Frame | undefined;
	const resources = new AsyncDisposableStack();
	const binding = await lifecycle(() =>
		page.exposeBinding(name, async ({ frame }) => {
			const previous = active;
			active = frame;
			if (previous && previous !== frame && !previous.isDetached())
				await previous.evaluate(dispatch, `${name}-hide`, {
					isolatedContext: false,
				});
		}),
	);
	// Patchright runs the init script in the main world. Reach the same world
	// on existing documents, including when the owning command was cancelled.
	async function apply(fn: typeof install) {
		if (page.isClosed()) return;
		const results = await Promise.allSettled(
			page.frames().map(async (frame) => {
				try {
					await frame.evaluate(fn, name, { isolatedContext: false });
				} catch (error) {
					if (!frame.isDetached()) throw error;
				}
			}),
		);
		const failure = results.find((result) => result.status === "rejected");
		if (failure) throw failure.reason;
	}
	resources.defer(() => binding.dispose());
	const dispose = () => lifecycle(() => resources.disposeAsync());
	try {
		signal?.throwIfAborted();
		const init = await lifecycle(() => page.addInitScript(install, name));
		// LIFO: prevent new installations before clearing every live document.
		resources.defer(() => apply(dispatch));
		resources.defer(() => init.dispose());
		signal?.throwIfAborted();
		await lifecycle(() => apply(install));
		signal?.throwIfAborted();
		return { dispose };
	} catch (error) {
		await dispose().catch(() => {});
		throw error;
	}
}
