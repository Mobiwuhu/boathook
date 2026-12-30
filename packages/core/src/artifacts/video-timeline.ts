import type { ActionCompleted } from "../runtime/action.ts";

const frameDelayMs = { cmd: 250, step: 250, mark: 100, nav: 400 };
const frameWindowMs = 800;
const maxHints = 4096;

type ActionEvent = {
	kind: keyof typeof frameDelayMs;
	label: string;
	startMs: number;
	endMs: number;
};

export type Timeline = {
	actions: (Pick<ActionEvent, "label" | "kind"> & { at: number; t: number })[];
	actionTimestamps: number[];
	timelineIncomplete?: true;
};

function seconds(ms: number) {
	return Math.round(ms / 10) / 100;
}

function frameCandidates(actions: Timeline["actions"]) {
	const result: number[] = [];
	let anchorMs = -Infinity;
	for (const t of actions.map((a) => a.t).sort((a, b) => a - b)) {
		const ms = Math.round(t * 1000);
		if (ms - anchorMs < frameWindowMs) result[result.length - 1] = t;
		else {
			result.push(t);
			anchorMs = ms;
		}
	}
	return result;
}

export class RecordingTimeline {
	private readonly origin = performance.now();
	private readonly steps: ActionEvent[] = [];
	private readonly hints: ActionEvent[] = [];
	private incomplete = false;

	get elapsedMs() {
		return performance.now() - this.origin;
	}

	get annotated() {
		return this.steps.length > 0 || this.incomplete;
	}

	mark(label: string) {
		const ms = this.elapsedMs;
		this.steps.push({ kind: "mark", label, startMs: ms, endMs: ms });
		return { t: seconds(ms), label };
	}

	navigate() {
		const ms = this.elapsedMs;
		this.hint({
			kind: "nav",
			label: /* i18n-technical: Stable MP4 navigation event name */ "navigate",
			startMs: ms,
			endMs: ms,
		});
	}

	confirm(event: ActionCompleted, step?: string) {
		try {
			const startMs = Math.max(0, event.startedAt - this.origin);
			const endMs = Math.max(startMs, event.completedAt - this.origin);
			if (step) this.steps.push({ kind: "step", label: step, startMs, endMs });
			else this.hint({ kind: "cmd", label: event.cmd, startMs, endMs });
		} catch {
			this.incomplete = true;
		}
	}

	private hint(event: ActionEvent) {
		const last = this.hints.at(-1);
		if (
			last?.kind === event.kind &&
			last.label === event.label &&
			event.endMs - last.startMs < frameWindowMs
		) {
			last.endMs = event.endMs;
			return;
		}
		if (this.hints.length === maxHints) this.hints.shift();
		this.hints.push(event);
	}

	snapshot(durationSeconds: number): Timeline {
		const maxMs = Math.max(0, durationSeconds * 1000 - 100);
		const events = [...this.steps, ...this.hints].sort(
			(a, b) => a.startMs - b.startMs,
		);
		const actions = events.map(({ kind, label, startMs, endMs }, i) => {
			const next = events[i + 1];
			let targetMs = endMs + frameDelayMs[kind];
			if (next && next.startMs > endMs + 150)
				targetMs = Math.min(targetMs, next.startMs - 100);
			return {
				at: seconds(startMs),
				t: seconds(Math.min(targetMs, maxMs)),
				kind,
				label,
			};
		});
		return {
			actions,
			actionTimestamps: frameCandidates(actions),
			...(this.incomplete && { timelineIncomplete: true }),
		};
	}
}
