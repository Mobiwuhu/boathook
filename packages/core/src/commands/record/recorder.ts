/**
 * Recording session manager — captures browser interactions as flow JSON.
 *
 * Maintains state for a recording in one browser session,
 * accumulates steps, deduplicates rapid keystrokes, and exports
 * valid FlowConfig JSON.
 */

import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "incur";
import type { FlowCommand, FlowConfig, FlowStep } from "../../config/schema.ts";

const MAX_RECORDED_EVENT_BYTES = 16 * 1024;
const field = z.string().max(4096);
const locator = field.refine((value) => !!value.trim());
// The page chooses a single replay target. Keep it unchanged through Flow export.
const interaction = z.object({
	timestamp: z.number(),
	target: z.xor([z.object({ selector: locator }), z.object({ name: locator })]),
});
const recordedInteraction = z.discriminatedUnion("type", [
	interaction.extend({ type: z.literal("click") }),
	interaction.extend({ type: z.literal("fill"), value: field }),
	interaction.extend({ type: z.literal("select"), value: field }),
]);
// Navigation is observed by the host on the bound main frame.
export type RecordedEvent =
	| z.output<typeof recordedInteraction>
	| { type: "navigation"; url: string; timestamp: number };

type RawStep = { event: RecordedEvent };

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
			isDeepStrictEqual(prev.event.target, curr.event.target) &&
			curr.event.timestamp >= prev.event.timestamp &&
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
			steps.push({ command: "goto", input: { url: event.url } });
			continue;
		}
		const input: NonNullable<FlowCommand["input"]> = { ...event.target };
		if (event.type === "select") {
			input.option = [event.value];
			input.by = "value";
		} else if (event.type === "fill") input.value = event.value;
		steps.push({ command: event.type, input });
	}

	return steps;
}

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
		return recordedInteraction.safeParse(envelope.event).data ?? null;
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
	return /* i18n-technical: Machine-readable syntax or value */ `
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
				return { name };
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
