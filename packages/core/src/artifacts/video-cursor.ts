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
	const svg = "http://www.w3.org/2000/svg";
	const arrow = document.createElementNS(svg, "svg");
	arrow.style.cssText = /* i18n-technical: Pointer CSS */ `
		position: absolute; top: 0; left: 0; width: 22px; height: 26px;
		transform-origin: 0 0; filter: drop-shadow(0 1px 1px #0008);
	`;
	const shape = document.createElementNS(svg, "path");
	shape.setAttribute("d", "M1 1 L17 13 L10 14 L6 21 Z");
	shape.setAttribute("fill", "white");
	shape.setAttribute("stroke", "black");
	shape.setAttribute("stroke-width", "1.5");
	shape.setAttribute("stroke-linejoin", "round");
	arrow.append(shape);
	root.append(arrow);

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
			if (!event.relatedTarget) host.remove();
			return;
		}
		if (!host.isConnected) {
			document.documentElement?.append(host);
			const claim = (window as unknown as Record<string, unknown>)[name];
			if (typeof claim === "function") void claim().catch(() => {});
		}
		const { clientX: x, clientY: y } = event;
		arrow.style.transform = `translate(${x}px,${y}px) scale(${event.buttons ? 0.8 : 1})`;
		if (event.type === "pointerup") {
			const text = sanitizeLabel(event.target);
			report("click", text ? `click ${text}` : undefined);
			return;
		}
		if (event.type !== "pointerdown") return;
		const ring = document.createElement("div");
		ring.style.cssText = /* i18n-technical: Click ripple CSS */ `
			position: absolute; left: ${x}px; top: ${y}px;
			margin: -32px; width: 64px; height: 64px; box-sizing: border-box;
			border: 2px solid #60a5fa; border-radius: 50%; background: #60a5fa80;
		`;
		root.prepend(ring);
		ring.animate(
			{ transform: ["scale(0)", "scale(1)"], opacity: [0.8, 0] },
			400,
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
	window.addEventListener(`${name}-hide`, () => host.remove(), options);
	window.addEventListener(
		name,
		() => {
			controller.abort();
			host.remove();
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
