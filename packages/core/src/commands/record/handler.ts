import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Frame, Page } from "playwright";
import type { Response } from "../../ipc/protocol.ts";
import { flagValue } from "../flags.ts";
import {
	createRecorder,
	getInjectedScript,
	stopInjectedScript,
} from "./recorder.ts";

type Observe = <T>(run: () => T) => Promise<Awaited<T>>;

function parseFlag(args: string[], flag: string): string | null {
	const value = flagValue(args, flag);
	// Don't swallow another flag as a value
	if (value === undefined || value.startsWith("--")) return null;
	return value;
}

export function createRecordHandler(recorder = createRecorder()) {
	let detach: (() => Promise<void>) | undefined;

	async function recordStart(
		page: Page,
		args: string[],
		observe: Observe,
	): Promise<Response> {
		if (recorder.isRecording()) {
			return {
				ok: false,
				error: "Recording already in progress. Use 'record stop' first.",
			};
		}

		const output = parseFlag(args, "--output") ?? "recording.flow.json";
		const name = parseFlag(args, "--name") ?? "recorded-flow";

		recorder.startSession(name, output);

		try {
			const observers = await observe(async () => {
				await using install = new AsyncDisposableStack();
				const binding = await page.exposeFunction(
					"__boathookRecordEvent",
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
				const script = getInjectedScript(recorder.getRecorderNonce());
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
		const json = JSON.stringify(config, null, 2);

		try {
			writeFileSync(resolvedPath, json, "utf-8");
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

	async function handleRecord(
		args: string[],
		withPage: (
			run: (page: Page, observe: Observe) => Promise<Response>,
		) => Promise<Response>,
	): Promise<Response> {
		if (args.length === 0) {
			return {
				ok: false,
				error:
					'Usage: boathook --session NAME record <subcommand>\n\nSubcommands:\n  start [--output file.flow.json] [--name "flow-name"]   Start recording\n  stop                                                   Stop and save\n  pause                                                  Pause capture\n  resume                                                 Resume capture',
			};
		}

		const subcommand = args[0];
		const subArgs = args.slice(1);

		switch (subcommand) {
			case "start":
				return withPage((page, observe) => recordStart(page, subArgs, observe));
			case "stop":
				return recordStop();
			case "pause":
				return recordPause();
			case "resume":
				return recordResume();
			default:
				return {
					ok: false,
					error: `Unknown record subcommand: "${subcommand}". Use: start, stop, pause, resume`,
				};
		}
	}
	return handleRecord;
}
