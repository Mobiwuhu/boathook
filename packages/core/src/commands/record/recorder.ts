/**
 * Recording session manager — captures browser interactions as flow JSON.
 *
 * Maintains state for a recording in one browser session,
 * accumulates steps, deduplicates rapid keystrokes, and exports
 * valid FlowConfig JSON.
 */

import { randomUUID } from "node:crypto";
import type { FlowCommand, FlowConfig, FlowStep } from "../../config/schema.ts";

/** Raw event from the injected browser script. */
export type RecordedEvent = {
	type: "click" | "fill" | "select" | "navigation";
	/** Target descriptor with targeting info. */
	target?: {
		accessibleName?: string;
		ariaLabel?: string;
		placeholder?: string;
		testId?: string;
		selector?: string;
	};
	/** Value for fill / select events. */
	value?: string;
	/** URL for navigation events. */
	url?: string;
	/** Timestamp in ms since epoch. */
	timestamp: number;
};

/** Internal recorded step before post-processing. */
type RawStep = {
	event: RecordedEvent;
};

/**
 * Build the best available target string for an element.
 * Priority: accessible name > aria-label > placeholder > data-testid > CSS selector.
 */
export function buildTarget(
	target?: RecordedEvent["target"],
): { name: string } | { selector: string } | undefined {
	if (!target) return;
	const name = [
		target.accessibleName,
		target.ariaLabel,
		target.placeholder,
	].find((value) => value?.trim());
	if (name) return { name };
	if (target.testId?.trim())
		return { selector: `[data-testid=${JSON.stringify(target.testId)}]` };
	if (target.selector?.trim()) return { selector: target.selector };
}

/**
 * Convert absolute URLs to {{base_url}} variables.
 * Detects the common base from the first navigation URL.
 */
export function replaceBaseUrl(steps: FlowStep[], baseUrl: string): FlowStep[] {
	if (!baseUrl) return steps;

	// Normalize: strip trailing slash
	const base = baseUrl.replace(/\/+$/, "");

	return steps.map((step) => {
		if ("command" in step && step.command === "goto") {
			const url = step.input?.url;
			if (
				typeof url === "string" &&
				(url === base ||
					url.startsWith(`${base}/`) ||
					url.startsWith(`${base}?`) ||
					url.startsWith(`${base}#`))
			) {
				return {
					...step,
					input: { ...step.input, url: url.replace(base, "{{base_url}}") },
				};
			}
		}
		return step;
	});
}

/**
 * Collapse rapid sequential fill events on the same target into a single fill step.
 * Two fill events are "rapid" if they share the same target and occur within 2 seconds.
 */
export function deduplicateSteps(rawSteps: RawStep[]): RawStep[] {
	const result: RawStep[] = [];
	for (const curr of rawSteps) {
		const prev = result.at(-1);

		// Collapse rapid fill events on the same target
		if (
			prev?.event.type === "fill" &&
			curr.event.type === "fill" &&
			JSON.stringify(buildTarget(prev.event.target)) ===
				JSON.stringify(buildTarget(curr.event.target)) &&
			(!prev.event.target?.selector ||
				prev.event.target.selector === curr.event.target?.selector) &&
			curr.event.timestamp - prev.event.timestamp < 2000
		) {
			// Replace previous with current (keeps latest value)
			result[result.length - 1] = curr;
			continue;
		}

		result.push(curr);
	}

	return result;
}

/**
 * Convert raw steps into FlowStep array.
 */
export function convertToFlowSteps(rawSteps: RawStep[]): FlowStep[] {
	const steps: FlowStep[] = [];

	for (const raw of rawSteps) {
		const { event } = raw;

		if (event.type === "navigation") {
			if (event.url) steps.push({ command: "goto", input: { url: event.url } });
			continue;
		}
		const target = buildTarget(event.target);
		if (!target) continue;
		const input: NonNullable<FlowCommand["input"]> = { ...target };
		if (event.type === "select") {
			input.option = [event.value ?? ""];
			input.by = "value";
		} else if (event.type === "fill") input.value = event.value ?? "";
		steps.push({ command: event.type, input });
	}

	return steps;
}

const MAX_RECORDED_EVENT_BYTES = 16 * 1024;
const MAX_RECORDED_STRING_LENGTH = 4096;
const RECORDED_EVENT_TYPES = new Set(["click", "fill", "select", "navigation"]);

export function createRecorder() {
	let recording = false;
	let paused = false;
	let rawSteps: RawStep[] = [];
	let flowName = "recorded-flow";
	let outputPath = "";
	let detectedBaseUrl = "";
	let recordNonce = "";

	function isRecording(): boolean {
		return recording;
	}

	function isPaused(): boolean {
		return paused;
	}

	function startSession(name: string, output: string): void {
		recording = true;
		paused = false;
		rawSteps = [];
		flowName = name || "recorded-flow";
		outputPath = output;
		detectedBaseUrl = "";
		recordNonce = randomUUID();
	}

	function stopSession(): {
		config: FlowConfig;
		outputPath: string;
	} {
		const deduplicated = deduplicateSteps(rawSteps);
		let steps = convertToFlowSteps(deduplicated);

		if (detectedBaseUrl) {
			steps = replaceBaseUrl(steps, detectedBaseUrl);
		}

		const config: FlowConfig = {
			description: flowName,
			...(detectedBaseUrl && { variables: ["base_url"] }),
			steps,
		};

		const result = { config, outputPath };

		// Reset state
		recording = false;
		paused = false;
		rawSteps = [];
		recordNonce = "";

		return result;
	}

	function pauseSession(): void {
		paused = true;
	}

	function resumeSession(): void {
		paused = false;
	}

	function pushEvent(event: RecordedEvent): void {
		if (!recording || paused) return;

		// Detect base URL from first navigation
		if (event.type === "navigation") {
			const url = event.url && URL.parse(event.url);
			if (!url) return;
			if (
				!detectedBaseUrl &&
				(url.protocol === "http:" || url.protocol === "https:")
			)
				detectedBaseUrl = url.origin;
		} else if (!buildTarget(event.target)) {
			return;
		}

		rawSteps.push({ event });
	}

	function getStepCount(): number {
		return rawSteps.length;
	}

	function getRecorderNonce(): string {
		return recordNonce;
	}

	function parseRecordedEventPayload(raw: string): RecordedEvent | null {
		if (
			!recordNonce ||
			typeof raw !== "string" ||
			raw.length > MAX_RECORDED_EVENT_BYTES
		) {
			return null;
		}

		let payload: unknown;
		try {
			payload = JSON.parse(raw);
		} catch {
			return null;
		}
		if (
			typeof payload !== "object" ||
			payload === null ||
			Array.isArray(payload)
		) {
			return null;
		}

		const envelope = payload as Record<string, unknown>;
		if (envelope.nonce !== recordNonce) return null;
		return validateRecordedEvent(envelope.event);
	}

	return {
		isRecording,
		isPaused,
		startSession,
		stopSession,
		pauseSession,
		resumeSession,
		pushEvent,
		getStepCount,
		getRecorderNonce,
		parseRecordedEventPayload,
	};
}

function safeString(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	return value.length <= MAX_RECORDED_STRING_LENGTH ? value : undefined;
}

function validateRecordedEvent(value: unknown): RecordedEvent | null {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return null;
	}
	const raw = value as Record<string, unknown>;
	if (
		typeof raw.type !== "string" ||
		!RECORDED_EVENT_TYPES.has(raw.type) ||
		typeof raw.timestamp !== "number" ||
		!Number.isFinite(raw.timestamp)
	) {
		return null;
	}

	const event: RecordedEvent = {
		type: raw.type as RecordedEvent["type"],
		timestamp: raw.timestamp,
	};

	if (raw.target !== undefined) {
		if (
			typeof raw.target !== "object" ||
			raw.target === null ||
			Array.isArray(raw.target)
		) {
			return null;
		}
		const target = raw.target as Record<string, unknown>;
		const sanitizedTarget: NonNullable<RecordedEvent["target"]> = {};
		for (const key of [
			"accessibleName",
			"ariaLabel",
			"placeholder",
			"testId",
			"selector",
		] as const) {
			const str = safeString(target[key]);
			if (str !== undefined) sanitizedTarget[key] = str;
		}
		event.target = sanitizedTarget;
	}

	if (raw.value !== undefined) {
		const value = safeString(raw.value);
		if (value === undefined) return null;
		event.value = value;
	}

	if (raw.url !== undefined) {
		const url = safeString(raw.url);
		if (url === undefined) return null;
		event.url = url;
	}

	return event;
}

/**
 * Returns the JavaScript to inject into the page that captures user interactions
 * and forwards them via the exposed __boathookRecordEvent function.
 */
export const stopInjectedScript = "window.__boathookStopRecorder?.()";
export function recorderBindingName(nonce: string) {
	return `__boathookRecordEvent_${nonce}`;
}

export function getInjectedScript(nonce = ""): string {
	const encodedNonce = JSON.stringify(nonce);
	const binding = JSON.stringify(recorderBindingName(nonce));
	return `
(function() {
	window.__boathookStopRecorder?.();
	const controller = new AbortController();
	window.__boathookStopRecorder = () => controller.abort();
	const listen = { capture: true, signal: controller.signal };
	const nonce = ${encodedNonce};

	function getTargetInfo(el) {
		if (!el || !el.tagName) return {};
		if (el.id) {
			const selector = '#' + CSS.escape(el.id);
			if (document.querySelectorAll(selector).length === 1) return { selector };
		}
		const testId = el.getAttribute('data-testid');
		if (testId) {
			const selector = '[data-testid=' + CSS.escape(testId) + ']';
			if (document.querySelectorAll(selector).length === 1) return { selector };
		}
		const clickable = 'button, a[href], [role="button"], [role="link"]';
		const nameOf = (node) => (node.getAttribute('aria-label') || node.textContent).trim();
		if (el.matches(clickable)) {
			const name = nameOf(el);
			const peers = Array.from(document.querySelectorAll(clickable));
			if (name && name.length < 100 && peers.filter((peer) => nameOf(peer).toLowerCase().includes(name.toLowerCase())).length === 1)
				return { accessibleName: name };
		}
		const path = [];
		for (let node = el; node; node = node.parentElement) {
			let index = 1;
			for (let previous = node.previousElementSibling; previous; previous = previous.previousElementSibling)
				if (previous.localName === node.localName) index++;
			path.unshift(CSS.escape(node.localName) + ':nth-of-type(' + index + ')');
			const selector = path.join(' > ');
			if (document.querySelectorAll(selector).length === 1) return { selector };
		}
		return {};
	}

	function send(event) {
		window[${binding}](JSON.stringify({ nonce, event }));
	}

	// Click handler
	document.addEventListener('click', function(e) {
		const target = e.target?.closest?.('button, a[href], [role="button"], [role="link"]') ?? e.target;
		if (!target || !target.tagName) return;
		if (target.tagName === 'SELECT' || target.tagName === 'OPTION') return;
		try {
			send({
				type: 'click',
				target: getTargetInfo(target),
				timestamp: Date.now()
			});
		} catch(err) {}
	}, listen);

	// Input/change handler for fills
	document.addEventListener('input', function(e) {
		const target = e.target;
		if (!target) return;
		const tag = target.tagName;
		if ((tag === 'INPUT' && ['email', 'number', 'password', 'search', 'tel', 'text', 'url'].includes(target.type)) || tag === 'TEXTAREA') {
			try {
				send({
					type: 'fill',
					target: getTargetInfo(target),
					value: target.value,
					timestamp: Date.now()
				});
			} catch(err) {}
		}
	}, listen);

	// Select change handler
	document.addEventListener('change', function(e) {
		const target = e.target;
		if (!target || target.tagName !== 'SELECT') return;
		try {
			send({
				type: 'select',
				target: getTargetInfo(target),
				value: target.value,
				timestamp: Date.now()
			});
		} catch(err) {}
	}, listen);
})();
`;
}
