import { existsSync, mkdirSync, statSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { t } from "@boathook/i18n";
import type { BrowserContext } from "playwright";
import {
	applyArtifactRetention,
	artifactDirectory,
	defaultArtifactPath,
	formatArtifactBytes,
	listArtifactFiles,
	TRACE_ARTIFACT_KIND,
} from "../artifacts/store.ts";
import type { Response } from "../ipc/protocol.ts";
import { jsonResponse } from "../ipc/result.ts";
import { compiledExecutable } from "../runtime/executables.ts";
import { type ExecutionScope, stepSignal } from "../runtime/timeout.ts";

const tracesDirectory = artifactDirectory("traces");
type Tracing = BrowserContext["tracing"];

export function createTraceRecorder({
	tracesDir = tracesDirectory,
	retention,
}: {
	tracesDir?: string;
	retention?: string;
} = {}) {
	let startedAt: number | undefined;
	let capturesScreens = false;
	return {
		get capturesScreens() {
			return capturesScreens;
		},
		get startedAt() {
			return startedAt;
		},
		async start(
			tracing: Pick<Tracing, "start">,
			{
				screenshots = false,
				snapshots = false,
			}: { screenshots?: boolean; snapshots?: boolean },
			json = false,
		): Promise<Response> {
			if (startedAt !== undefined)
				return {
					ok: false,
					error: t("commands.trace.traceRecordingAlreadyInProgressStop"),
				};
			try {
				await tracing.start({ screenshots, snapshots });
				startedAt = Date.now();
				capturesScreens = screenshots;
			} catch (error) {
				return {
					ok: false,
					error: t("commands.trace.failedStartTrace", {
						value: errorMessage(error),
					}),
				};
			}
			if (json)
				return jsonResponse({
					recording: true,
					startedAt,
					screenshots,
					snapshots,
				});
			const features = [
				screenshots && "screenshots",
				snapshots && "snapshots",
			].filter(Boolean);
			const detail = features.length ? ` with ${features.join(", ")}` : "";
			return {
				ok: true,
				data: t("commands.trace.traceRecordingStartedUseSessionName", {
					detail,
				}),
			};
		},
		async stop(
			tracing: Pick<Tracing, "stop">,
			out?: string,
			json = false,
		): Promise<Response> {
			if (startedAt === undefined)
				return {
					ok: false,
					error: t("commands.trace.noTraceRecordingInProgressStart"),
				};

			const savePath = out ?? defaultArtifactPath(tracesDir, "trace", "zip");
			try {
				mkdirSync(dirname(savePath), { recursive: true });
			} catch (error) {
				return {
					ok: false,
					error: t("commands.trace.failedPrepareOutputDirectory", {
						value: errorMessage(error),
					}),
				};
			}

			try {
				await tracing.stop({ path: savePath });
			} catch (error) {
				return {
					ok: false,
					error: t("commands.trace.failedStopTrace", {
						value: errorMessage(error),
					}),
				};
			}
			const elapsed = Math.floor((Date.now() - startedAt) / 1000);
			startedAt = undefined;
			capturesScreens = false;
			if (!existsSync(savePath))
				return {
					ok: false,
					error: t("commands.trace.traceStoppedButFileWasNot", { savePath }),
				};
			const attachments = [
				{
					name: t("commands.trace.attachment.trace"),
					path: resolve(savePath),
					contentType: "application/zip",
				},
			];
			try {
				applyArtifactRetention(tracesDir, TRACE_ARTIFACT_KIND, retention);
			} catch (error) {
				return {
					ok: false,
					error: t("commands.trace.failedApplyTraceRetention", {
						value: errorMessage(error),
					}),
					attachments,
				};
			}
			if (json)
				return {
					...jsonResponse({ path: resolve(savePath), elapsedSeconds: elapsed }),
					attachments,
				};
			return {
				ok: true,
				data: t("commands.trace.traceSavedSRecordingViewSession", {
					savePath,
					elapsed,
					savePath2: savePath,
				}),
				attachments,
			};
		},
	};
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function listTraces(
	tracesDir = tracesDirectory,
	json = false,
): Response {
	const traces = listArtifactFiles(tracesDir, TRACE_ARTIFACT_KIND);
	if (json) return jsonResponse(traces);
	if (!traces.length)
		return { ok: true, data: t("commands.trace.noTracesFound") };
	const lines = traces.map(
		(trace) =>
			`${trace.name}  ${formatArtifactBytes(trace.sizeBytes)}  ${new Date(trace.mtimeMs).toISOString()}`,
	);
	return {
		ok: true,
		data: t("commands.trace.list", {
			count: traces.length,
			entries: lines.join("\n"),
		}),
	};
}

async function spawnViewer(
	trace: string,
	port: string | undefined,
	signal: AbortSignal,
) {
	signal.throwIfAborted();
	const ready = Promise.withResolvers<string>();
	const child = Bun.spawn(
		[
			process.execPath,
			...(compiledExecutable ? [] : [Bun.main]),
			"--boathook-trace-viewer",
			trace,
			...(port === undefined ? [] : [port]),
		],
		{
			stdio: ["ignore", "ignore", "ignore"],
			ipc(message: { url: string } | { error: string }) {
				if ("url" in message) ready.resolve(message.url);
				else ready.reject(new Error(message.error));
			},
			onExit() {
				ready.reject(new Error(t("commands.trace.viewerStartupFailed")));
			},
		},
	);
	const cancel = () => ready.reject(signal.reason);
	signal.addEventListener("abort", cancel, { once: true });
	try {
		const url = await ready.promise;
		signal.throwIfAborted();
		child.disconnect();
		child.unref();
		return { pid: child.pid, url };
	} catch (error) {
		child.kill();
		throw error;
	} finally {
		signal.removeEventListener("abort", cancel);
	}
}

export async function viewTrace(
	{
		path,
		latest,
		port,
		json,
	}: { path?: string; latest?: boolean; port?: string; json?: boolean },
	{
		spawn = spawnViewer,
		tracesDir = tracesDirectory,
		...execution
	}: ExecutionScope & {
		spawn?: typeof spawnViewer;
		tracesDir?: string;
	} = {},
): Promise<Response> {
	const selected = latest
		? listArtifactFiles(tracesDir, TRACE_ARTIFACT_KIND)[0]?.path
		: path;
	if (!selected)
		return {
			ok: false,
			error: latest
				? t("commands.trace.noTraceFilesFoundRecordOne")
				: t("commands.trace.provideTraceFilePathOrUse"),
		};
	const tracePath = resolve(selected);
	if (!statSync(tracePath, { throwIfNoEntry: false })?.isFile())
		return {
			ok: false,
			error: t("commands.trace.traceFileNotFound", { tracePath }),
		};
	if (port !== undefined && (!/^\d+$/.test(port) || Number(port) > 65535))
		return { ok: false, error: t("commands.trace.invalidPort") };
	try {
		const { pid, url } = await spawn(tracePath, port, stepSignal(execution));
		if (json) return jsonResponse({ path: tracePath, url, pid });
		const parts = [
			t("commands.trace.traceViewerOpened", { value: basename(tracePath) }),
			url,
			t("commands.trace.pid", { pid }),
		];
		return { ok: true, data: parts.join("\n") };
	} catch (error) {
		return {
			ok: false,
			error: t("commands.trace.failedLaunchTraceViewer", {
				value: errorMessage(error),
			}),
		};
	}
}
