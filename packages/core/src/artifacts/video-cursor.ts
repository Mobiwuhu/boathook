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

	let lastPoint: { x: number; y: number } | undefined;
	let lastTrail = 0;

	function hide() {
		lastPoint = undefined;
		lastTrail = 0;
		host.remove();
		while (root.firstChild && root.firstChild !== pointer)
			root.firstChild.remove();
	}

	function spawnTrail(
		px: number,
		py: number,
		size: number,
		alpha: number,
		duration: number,
	) {
		const half = size / 2;
		const dot = document.createElement("div");
		dot.style.cssText = /* i18n-technical: Pointer trail CSS */ `
			position: absolute; left: ${px}px; top: ${py}px;
			margin: ${-half}px; width: ${size}px; height: ${size}px;
			border-radius: 50%; background: #ff3b30;
		`;
		root.prepend(dot);
		dot.animate(
			{ transform: ["scale(1)", "scale(0.35)"], opacity: [alpha, 0] },
			{ duration, easing: "ease-out" },
		).onfinish = () => dot.remove();
	}

	function sanitizeLabel(target: EventTarget | null): string | undefined {
		if (!(target instanceof Element)) return;
		const el = target.closest(
			'button,a,[role="button"],[role="tab"],[role="menuitem"],[role="option"],label,summary',
		);
		if (!el) return;
		if (
			el.matches("input,textarea,select,[contenteditable]") ||
			el.querySelector("input,textarea,select,[contenteditable]")
		) {
			const aria = el.getAttribute("aria-label")?.trim();
			if (!aria) return;
			const cleanAria = aria.replace(/\s+/g, " ").trim();
			return cleanAria ? cleanAria.slice(0, 28) : undefined;
		}
		const raw = (el.getAttribute("aria-label") || el.textContent || "")
			.replace(/\s+/g, " ")
			.trim();
		if (!raw) return;
		return raw.length > 28 ? `${raw.slice(0, 27)}…` : raw;
	}
	function report(kind: "click" | "key", label?: string) {
		const send = (window as unknown as Record<string, unknown>)[name];
		if (typeof send === "function")
			void send(label ? { kind, label } : kind).catch(() => {});
	}
	function paint(event: PointerEvent) {
		if (!event.isTrusted || event.pointerType !== "mouse") return;
		if (event.type === "pointerout") {
			if (!event.relatedTarget) hide();
			return;
		}
		if (!host.isConnected) {
			document.documentElement?.append(host);
			const claim = (window as unknown as Record<string, unknown>)[name];
			if (typeof claim === "function") void claim().catch(() => {});
		}
		const { clientX: x, clientY: y } = event;
		pointer.style.transform = `translate(${x}px,${y}px) scale(${event.buttons ? 1.18 : 1})`;
		if (event.type === "pointermove") {
			if (lastPoint) {
				const dx = x - lastPoint.x;
				const dy = y - lastPoint.y;
				const dist = Math.hypot(dx, dy);
				const now = performance.now();
				if (dist >= 24) {
					const span = Math.min(dist, 160);
					const ux = dx / dist;
					const uy = dy / dist;
					for (let k = 3; k >= 1; k--) {
						const offset = (span * k) / 4;
						spawnTrail(
							x - ux * offset,
							y - uy * offset,
							9 - k * 1.3,
							0.52 - k * 0.1,
							380 - k * 45,
						);
					}
					lastTrail = now;
				} else if (dist >= 8 && now - lastTrail >= 35) {
					spawnTrail(lastPoint.x, lastPoint.y, 8, 0.45, 320);
					lastTrail = now;
				}
			}
			lastPoint = { x, y };
			return;
		}
		if (event.type === "pointerup") {
			const text = sanitizeLabel(event.target);
			report("click", text ? `click ${text}` : undefined);
			return;
		}
		if (event.type !== "pointerdown") return;
		const ring = document.createElement("div");
		ring.style.cssText = /* i18n-technical: Click ripple CSS */ `
			position: absolute; left: ${x}px; top: ${y}px;
			margin: -36px; width: 72px; height: 72px; box-sizing: border-box;
			border: 3px solid #ff3b30; border-radius: 50%; background: #ff3b3048;
		`;
		root.prepend(ring);
		ring.animate(
			{ transform: ["scale(0.28)", "scale(1)"], opacity: [0.92, 0] },
			{ duration: 500, easing: "ease-out" },
		).onfinish = () => ring.remove();
	}
	for (const type of [
		"pointermove",
		"pointerdown",
		"pointerup",
		"pointerout",
	] as const)
		window.addEventListener(type, paint, options);
	// Forward throttled keydown timestamps only — never read key values or text.
	let lastKey = 0;
	window.addEventListener(
		"keydown",
		(event) => {
			if (!event.isTrusted) return;
			const now = performance.now();
			if (now - lastKey < 300) return;
			lastKey = now;
			report("key");
		},
		options,
	);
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
	onAction?: (kind: "click" | "key", label?: string) => void,
) {
	const name = `__boathookCursor_${randomUUID()}`;
	// CDP can deliver a move directly to an out-of-process frame without
	// sending pointerout to the old document. Only a new owner calls the binding.
	let active: Frame | undefined;
	const resources = new AsyncDisposableStack();
	const binding = await lifecycle(() =>
		page.exposeBinding(name, async ({ frame }, payload?: unknown) => {
			if (payload === "click" || payload === "key") {
				onAction?.(payload);
				return;
			}
			if (
				payload &&
				typeof payload === "object" &&
				"kind" in payload &&
				((payload as { kind?: unknown }).kind === "click" ||
					(payload as { kind?: unknown }).kind === "key")
			) {
				const rawLabel = (payload as { label?: unknown }).label;
				const label =
					typeof rawLabel === "string" && rawLabel.trim()
						? rawLabel.trim().slice(0, 40)
						: undefined;
				onAction?.((payload as { kind: "click" | "key" }).kind, label);
				return;
			}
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

export async function attachPageLoadTracker(
	page: Page,
	lifecycle: VideoLifecycle,
	onLoad: (label?: string) => void,
) {
	if (typeof page.on !== "function") {
		return { dispose: async () => {} };
	}
	let active = true;
	const listener = () => {
		if (!active) return;
		let label: string | undefined;
		try {
			if (typeof page.url === "function") {
				const url = new URL(page.url());
				if (url.protocol === "http:" || url.protocol === "https:") {
					const path =
						url.pathname && url.pathname !== "/" ? url.pathname : "/";
					label = `navigate ${path.slice(0, 30)}`;
				}
			}
		} catch {
			// Ignore non-HTTP or transient URLs.
		}
		onLoad(label);
	};
	await lifecycle(async () => {
		page.on("load", listener);
	});
	return {
		dispose: async () => {
			if (!active) return;
			active = false;
			if (typeof page.off !== "function") return;
			await lifecycle(async () => {
				page.off("load", listener);
			}).catch(() => {});
		},
	};
}
