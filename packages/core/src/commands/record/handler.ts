import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { t } from "@boathook/i18n";
import type { Frame, Page } from "playwright";
import type { PageDialogs } from "../../browser/dialogs.ts";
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
	let active: { dialogs: PageDialogs; detach: () => Promise<void> } | undefined;

	async function recordStart(
		page: Page,
		{ out: output, name }: { out: string; name: string },
		observe: Observe,
		dialogs: PageDialogs,
	): Promise<Response> {
		if (recorder.isRecording()) {
			return {
				ok: false,
				error: t("commands.handler.recordingAlreadyInProgressUseRecord"),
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
			active = {
				dialogs,
				detach: () =>
					observe(async () => {
						if (!page.isClosed()) await observers.disposeAsync();
					}),
			};
		} catch (error) {
			recorder.stopSession();
			throw error;
		}

		return {
			ok: true,
			data: t("commands.handler.recordingStartedOutputFlowName", {
				output,
				name,
			}),
		};
	}

	async function recordStop(): Promise<Response> {
		if (!recorder.isRecording()) {
			return { ok: false, error: t("commands.handler.noRecordingInProgress") };
		}

		// Stop can be requested from another tab. Check the recording page
		// before consuming the steps or touching the output file.
		active?.dialogs.assertUnblocked();
		const { config, outputPath } = recorder.stopSession();
		const cleanup = active?.detach;
		active = undefined;

		const resolvedPath = resolve(outputPath);
		try {
			if (!config.steps.length)
				return {
					ok: false,
					error: t("commands.handler.noReplayableStepsWereRecorded"),
				};
			const validated = flowSchema.parse(config);
			writeFileSync(resolvedPath, JSON.stringify(validated, null, 2), "utf-8");
		} catch (err) {
			return {
				ok: false,
				error: t("commands.handler.failedWriteRecording", {
					suffix: err instanceof Error ? err.message : String(err),
				}),
			};
		} finally {
			await cleanup?.();
		}

		return {
			ok: true,
			data: t("commands.handler.recordingStoppedStepSSaved", {
				length: config.steps.length,
				resolvedPath,
			}),
		};
	}

	async function recordPause(): Promise<Response> {
		if (!recorder.isRecording()) {
			return { ok: false, error: t("commands.handler.noRecordingInProgress") };
		}
		if (recorder.isPaused()) {
			return { ok: false, error: t("commands.handler.recordingAlreadyPaused") };
		}

		recorder.pauseSession();
		return {
			ok: true,
			data: t("commands.handler.recordingPausedStepSCapturedSo", {
				getStepCount: recorder.getStepCount(),
			}),
		};
	}

	async function recordResume(): Promise<Response> {
		if (!recorder.isRecording()) {
			return { ok: false, error: t("commands.handler.noRecordingInProgress") };
		}
		if (!recorder.isPaused()) {
			return { ok: false, error: t("commands.handler.recordingNotPaused") };
		}

		recorder.resumeSession();
		return { ok: true, data: t("commands.handler.recordingResumed") };
	}

	return {
		start: recordStart,
		stop: recordStop,
		pause: recordPause,
		resume: recordResume,
	};
}
