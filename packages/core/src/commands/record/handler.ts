import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Frame, Page } from "playwright";
import { flowSchema } from "../../config/schema.ts";
import type { Response } from "../../ipc/protocol.ts";
import {
	createRecorder,
	getInjectedScript,
	recorderBindingName,
	stopInjectedScript,
} from "./recorder.ts";

type Observe = <T>(run: () => T) => Promise<Awaited<T>>;

export function createRecordHandler(recorder = createRecorder()) {
	let detach: (() => Promise<void>) | undefined;

	async function recordStart(
		page: Page,
		{ out: output, name }: { out: string; name: string },
		observe: Observe,
	): Promise<Response> {
		if (recorder.isRecording()) {
			return {
				ok: false,
				error: "Recording already in progress. Use 'record stop' first.",
			};
		}

		recorder.startSession(name, output);
		const nonce = recorder.getRecorderNonce();

		try {
			const observers = await observe(async () => {
				await using install = new AsyncDisposableStack();
				const binding = await page.exposeFunction(
					recorderBindingName(nonce),
					(raw: string) => {
						const event = recorder.parseRecordedEventPayload(raw);
						if (event) recorder.pushEvent(event);
					},
				);
				install.defer(() => binding.dispose());
				const onNavigation = (frame: Frame) => {
					if (frame !== page.mainFrame()) return;
					recorder.pushEvent({
						type: "navigation",
						url: frame.url(),
						timestamp: Date.now(),
					});
				};
				page.on("framenavigated", onNavigation);
				install.defer(() => {
					page.off("framenavigated", onNavigation);
				});
				const script = getInjectedScript(nonce);
				const init = await page.addInitScript(script);
				install.defer(async () => {
					await init.dispose();
					await Promise.allSettled(
						page
							.frames()
							.map((frame) =>
								frame.evaluate(stopInjectedScript, undefined, false),
							),
					);
				});
				await page.evaluate(script, undefined, false);
				return install.move();
			});
			detach = () =>
				observe(async () => {
					if (!page.isClosed()) await observers.disposeAsync();
				});
		} catch (error) {
			recorder.stopSession();
			throw error;
		}

		return {
			ok: true,
			data: `Recording started. Output: ${output}, Flow name: "${name}"`,
		};
	}

	async function recordStop(): Promise<Response> {
		if (!recorder.isRecording()) {
			return { ok: false, error: "No recording in progress." };
		}

		const { config, outputPath } = recorder.stopSession();
		const cleanup = detach;
		detach = undefined;

		const resolvedPath = resolve(outputPath);
		try {
			if (!config.steps.length)
				return { ok: false, error: "No replayable steps were recorded." };
			const validated = flowSchema.parse(config);
			writeFileSync(resolvedPath, JSON.stringify(validated, null, 2), "utf-8");
		} catch (err) {
			return {
				ok: false,
				error: `Failed to write recording: ${err instanceof Error ? err.message : String(err)}`,
			};
		} finally {
			await cleanup?.();
		}

		return {
			ok: true,
			data: `Recording stopped. ${config.steps.length} step(s) saved to ${resolvedPath}`,
		};
	}

	async function recordPause(): Promise<Response> {
		if (!recorder.isRecording()) {
			return { ok: false, error: "No recording in progress." };
		}
		if (recorder.isPaused()) {
			return { ok: false, error: "Recording is already paused." };
		}

		recorder.pauseSession();
		return {
			ok: true,
			data: `Recording paused. ${recorder.getStepCount()} step(s) captured so far.`,
		};
	}

	async function recordResume(): Promise<Response> {
		if (!recorder.isRecording()) {
			return { ok: false, error: "No recording in progress." };
		}
		if (!recorder.isPaused()) {
			return { ok: false, error: "Recording is not paused." };
		}

		recorder.resumeSession();
		return { ok: true, data: "Recording resumed." };
	}

	return {
		start: recordStart,
		stop: recordStop,
		pause: recordPause,
		resume: recordResume,
	};
}
