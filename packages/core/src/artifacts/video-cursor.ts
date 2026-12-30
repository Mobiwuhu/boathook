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
	const svgNs = "http://www.w3.org/2000/svg";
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
	let glideAnim: Animation | undefined;
	let glideEnd = 0;
	let trailSeq = 0;

	function hide() {
		glideAnim?.cancel();
		glideAnim = undefined;
		glideEnd = 0;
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
		delay = 0,
	) {
		const half = size / 2;
		const dot = document.createElement("div");
		dot.style.cssText = /* i18n-technical: Pointer trail CSS */ `
			position: absolute; left: ${px}px; top: ${py}px;
			margin: ${-half}px; width: ${size}px; height: ${size}px;
			border-radius: 50%; background: #ff3b30; opacity: 0;
		`;
		root.prepend(dot);
		const anim = dot.animate(
			{ transform: ["scale(1)", "scale(0.35)"], opacity: [alpha, 0] },
			{ duration, delay, easing: "ease-out" },
		);
		anim.onfinish = () => dot.remove();
		anim.oncancel = () => dot.remove();
	}

	function spawnGlideStreak(
		x1: number,
		y1: number,
		x2: number,
		y2: number,
		glideMs: number,
	) {
		const len = Math.hypot(x2 - x1, y2 - y1);
		const pad = 12;
		const minX = Math.min(x1, x2) - pad;
		const minY = Math.min(y1, y2) - pad;
		const w = Math.max(1, Math.abs(x2 - x1) + pad * 2);
		const h = Math.max(1, Math.abs(y2 - y1) + pad * 2);
		const gradId = `bh-t-${++trailSeq}`;
		const svg = document.createElementNS(svgNs, "svg");
		svg.setAttribute("width", String(w));
		svg.setAttribute("height", String(h));
		svg.style.cssText = /* i18n-technical: Pointer streak CSS */ `
			position: absolute; left: ${minX}px; top: ${minY}px; overflow: visible;
		`;
		const defs = document.createElementNS(svgNs, "defs");
		const grad = document.createElementNS(svgNs, "linearGradient");
		grad.setAttribute("id", gradId);
		grad.setAttribute("gradientUnits", "userSpaceOnUse");
		grad.setAttribute("x1", String(x1 - minX));
		grad.setAttribute("y1", String(y1 - minY));
		grad.setAttribute("x2", String(x2 - minX));
		grad.setAttribute("y2", String(y2 - minY));
		const s0 = document.createElementNS(svgNs, "stop");
		s0.setAttribute("offset", "0%");
		s0.setAttribute("stop-color", "#ff3b30");
		s0.setAttribute("stop-opacity", "0");
		const s1 = document.createElementNS(svgNs, "stop");
		s1.setAttribute("offset", "100%");
		s1.setAttribute("stop-color", "#ff3b30");
		s1.setAttribute("stop-opacity", "0.72");
		grad.append(s0, s1);
		defs.append(grad);
		const line = document.createElementNS(svgNs, "line");
		line.setAttribute("x1", String(x1 - minX));
		line.setAttribute("y1", String(y1 - minY));
		line.setAttribute("x2", String(x2 - minX));
		line.setAttribute("y2", String(y2 - minY));
		line.setAttribute("stroke", `url(#${gradId})`);
		line.setAttribute("stroke-width", "5");
		line.setAttribute("stroke-linecap", "round");
		line.setAttribute("stroke-dasharray", String(len));
		line.setAttribute("stroke-dashoffset", String(len));
		svg.append(defs, line);
		root.prepend(svg);
		line.animate([{ strokeDashoffset: len }, { strokeDashoffset: 0 }], {
			duration: glideMs,
			easing: "cubic-bezier(0.22, 1, 0.36, 1)",
			fill: "forwards",
		});
		const fade = svg.animate(
			[
				{ opacity: 0.9, offset: 0 },
				{ opacity: 0.78, offset: 0.45 },
				{ opacity: 0, offset: 1 },
			],
			{ duration: glideMs + 340, easing: "ease-out" },
		);
		fade.onfinish = () => svg.remove();
		fade.oncancel = () => svg.remove();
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
		const scale = event.buttons ? 1.18 : 1;
		pointer.style.transform = `translate(${x}px,${y}px) scale(${scale})`;
		if (event.type === "pointermove") {
			if (lastPoint) {
				const dx = x - lastPoint.x;
				const dy = y - lastPoint.y;
				const dist = Math.hypot(dx, dy);
				const now = performance.now();
				if (dist >= 16) {
					const glideMs = Math.min(260, Math.max(150, Math.round(dist * 0.28)));
					glideAnim?.cancel();
					const anim = pointer.animate(
						[
							{
								transform: `translate(${lastPoint.x}px,${lastPoint.y}px) scale(${scale})`,
							},
							{ transform: `translate(${x}px,${y}px) scale(${scale})` },
						],
						{ duration: glideMs, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
					);
					glideAnim = anim;
					glideEnd = now + glideMs;
					anim.onfinish = () => {
						if (glideAnim === anim) glideAnim = undefined;
					};
					spawnGlideStreak(lastPoint.x, lastPoint.y, x, y, glideMs);
					const steps = Math.min(5, Math.max(3, Math.round(dist / 90)));
					for (let i = 1; i <= steps; i++) {
						const frac = i / (steps + 1);
						spawnTrail(
							lastPoint.x + dx * frac,
							lastPoint.y + dy * frac,
							6 + frac * 4.5,
							0.3 + frac * 0.38,
							420,
							Math.round(glideMs * frac * 0.75),
						);
					}
					lastTrail = now;
				} else if (dist >= 6 && now - lastTrail >= 30) {
					glideAnim?.cancel();
					glideAnim = undefined;
					glideEnd = 0;
					spawnTrail(lastPoint.x, lastPoint.y, 9, 0.55, 360);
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
		const remainingGlide = Math.max(0, glideEnd - performance.now());
		const rippleDelay = Math.min(180, Math.round(remainingGlide * 0.55));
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
			{ duration: 500, delay: rippleDelay, easing: "ease-out" },
		);
		ripple.onfinish = () => ring.remove();
		ripple.oncancel = () => ring.remove();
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
