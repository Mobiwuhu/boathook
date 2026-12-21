import { existsSync, mkdirSync } from "node:fs";
import { mkdtemp, rename, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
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
import { installPackage } from "../runtime/package-manager.ts";
import { withPathLock } from "../session/lock.ts";
import { ensurePrivateDirectory, writeRecord } from "../storage/files.ts";
import { stateRoot } from "../storage/paths.ts";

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

const viewerVersion = "1.58.2";

async function traceViewerEntry() {
	const cwd = process.cwd();
	if (existsSync(join(cwd, "node_modules", ".bin", "playwright"))) {
		const manifest = Bun.resolveSync("playwright/package.json", cwd);
		return join(dirname(manifest), "cli.js");
	}
	const cache = ensurePrivateDirectory(
		join(stateRoot(), "cache", "trace-viewer"),
	);
	const directory = join(cache, viewerVersion);
	const entry = join(directory, "node_modules", "playwright", "cli.js");
	await withPathLock(join(cache, "install.lock"), async () => {
		if (existsSync(entry)) return;
		const stage = await mkdtemp(join(cache, ".stage-"));
		try {
			await writeRecord(join(stage, "package.json"), { private: true });
			const installed = await installPackage(
				stage,
				`playwright@${viewerVersion}`,
			)
				.then((dependencies) => dependencies.get("playwright"))
				.catch(() => null);
			if (
				installed?.version !== viewerVersion ||
				!existsSync(join(stage, "node_modules", "playwright", "cli.js"))
			)
				throw new Error(t("commands.trace.viewerInstallFailed"));
			await rm(directory, { recursive: true, force: true });
			await rename(stage, directory);
		} finally {
			await rm(stage, { recursive: true, force: true });
		}
	});
	return entry;
}

type ViewerProcess = { pid: number | undefined };
type SpawnFn = (args: string[]) => ViewerProcess | Promise<ViewerProcess>;

async function spawnViewer(args: string[]): Promise<ViewerProcess> {
	const entry = await traceViewerEntry();
	const proc = Bun.spawn(
		[
			process.execPath,
			...(compiledExecutable ? [] : [Bun.main]),
			"--boathook-trace-viewer",
			entry,
			...args,
		],
		{
			stdio: ["ignore", "ignore", "ignore"],
		},
	);
	proc.unref();
	return { pid: proc.pid };
}

export async function viewTrace(
	{ path, latest, port }: { path?: string; latest?: boolean; port?: string },
	{
		spawn = spawnViewer,
		tracesDir = tracesDirectory,
	}: { spawn?: SpawnFn; tracesDir?: string } = {},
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
	if (!existsSync(tracePath))
		return {
			ok: false,
			error: t("commands.trace.traceFileNotFound", { tracePath }),
		};
	const args: string[] = [];
	if (port) args.push("--port", port);
	args.push(tracePath);
	try {
		const { pid } = await spawn(args);
		const parts = [
			t("commands.trace.traceViewerOpened", { value: basename(tracePath) }),
		];
		if (port) parts.push(t("commands.trace.servingPort", { port }));
		if (pid) parts.push(t("commands.trace.pid", { pid }));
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
