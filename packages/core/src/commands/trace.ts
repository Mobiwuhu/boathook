import { existsSync, mkdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { BrowserContext } from "playwright";
import {
	applyArtifactRetention,
	artifactDirectory,
	cleanArtifacts,
	defaultArtifactPath,
	formatArtifactBytes,
	listArtifactFiles,
	TRACE_ARTIFACT_KIND,
} from "../artifacts/store.ts";
import type { Response } from "../ipc/protocol.ts";
import { jsonResponse } from "../ipc/result.ts";
import { bunCliEnv } from "../runtime/executables.ts";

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
	return {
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
					error:
						"Trace recording already in progress. Stop it first with 'boathook --session NAME trace stop'.",
				};
			try {
				await tracing.start({ screenshots, snapshots });
				startedAt = Date.now();
			} catch (error) {
				return {
					ok: false,
					error: `Failed to start trace: ${errorMessage(error)}`,
				};
			}
			const features = [
				screenshots && "screenshots",
				snapshots && "snapshots",
			].filter(Boolean);
			const detail = features.length ? ` with ${features.join(", ")}` : "";
			return {
				ok: true,
				data: `Trace recording started${detail}. Use 'boathook --session NAME trace stop --out trace.zip' to save.`,
			};
		},
		async stop(
			tracing: Pick<Tracing, "stop">,
			out?: string,
		): Promise<Response> {
			if (startedAt === undefined)
				return {
					ok: false,
					error:
						"No trace recording in progress. Start one with 'boathook --session NAME trace start'.",
				};

			const savePath = out ?? defaultArtifactPath(tracesDir, "trace", "zip");
			try {
				mkdirSync(dirname(savePath), { recursive: true });
			} catch (error) {
				return {
					ok: false,
					error: `Failed to prepare output directory: ${errorMessage(error)}`,
				};
			}

			try {
				await tracing.stop({ path: savePath });
			} catch (error) {
				return {
					ok: false,
					error: `Failed to stop trace: ${errorMessage(error)}`,
				};
			}
			const elapsed = Math.floor((Date.now() - startedAt) / 1000);
			startedAt = undefined;
			if (!existsSync(savePath))
				return {
					ok: false,
					error: `Trace stopped but file was not created at ${savePath}`,
				};
			const attachments = [
				{
					name: "Trace",
					path: resolve(savePath),
					contentType: "application/zip",
				},
			];
			try {
				applyArtifactRetention(tracesDir, TRACE_ARTIFACT_KIND, retention);
			} catch (error) {
				return {
					ok: false,
					error: `Failed to apply trace retention: ${errorMessage(error)}`,
					attachments,
				};
			}
			return {
				ok: true,
				data: `Trace saved to ${savePath} (${elapsed}s recording)\nView with: boathook --session NAME trace view ${savePath}`,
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
	if (!traces.length) return { ok: true, data: "No traces found." };
	const lines = traces.map(
		(trace) =>
			`${trace.name}  ${formatArtifactBytes(trace.sizeBytes)}  ${new Date(trace.mtimeMs).toISOString()}`,
	);
	return { ok: true, data: `${traces.length} trace(s):\n${lines.join("\n")}` };
}

export function cleanTraces(
	args: string[],
	tracesDir = tracesDirectory,
	json = false,
): Response {
	return cleanArtifacts(args, {
		dir: tracesDir,
		kind: TRACE_ARTIFACT_KIND,
		json,
	});
}

export type SpawnFn = (
	cmd: string,
	args: string[],
) => { pid: number | undefined };
function defaultSpawn(
	cmd: string,
	args: string[],
): { pid: number | undefined } {
	const proc = Bun.spawn([cmd, ...args], {
		env: bunCliEnv(),
		stdio: ["ignore", "ignore", "ignore"],
	});
	proc.unref();
	return { pid: proc.pid };
}

export function viewTrace(
	{ path, latest, port }: { path?: string; latest?: boolean; port?: string },
	{
		spawn = defaultSpawn,
		tracesDir = tracesDirectory,
	}: { spawn?: SpawnFn; tracesDir?: string } = {},
): Response {
	const selected = latest
		? listArtifactFiles(tracesDir, TRACE_ARTIFACT_KIND)[0]?.path
		: path;
	if (!selected)
		return {
			ok: false,
			error: latest
				? "No trace files found. Record one with 'boathook --session NAME trace start' then 'boathook --session NAME trace stop'."
				: "Provide a trace file path or use --latest. Usage: boathook --session NAME trace view <path>",
		};
	const tracePath = resolve(selected);
	if (!existsSync(tracePath))
		return { ok: false, error: `Trace file not found: ${tracePath}` };
	const localBin = join(process.cwd(), "node_modules", ".bin", "playwright");
	const args = existsSync(localBin)
		? [localBin, "show-trace"]
		: ["x", "--bun", "playwright@1.58.2", "show-trace"];
	if (port) args.push("--port", port);
	args.push(tracePath);
	try {
		const { pid } = spawn(process.execPath, args);
		const parts = [`Trace viewer opened for ${basename(tracePath)}`];
		if (port) parts.push(`Serving on port ${port}`);
		if (pid) parts.push(`(PID: ${pid})`);
		return { ok: true, data: parts.join("\n") };
	} catch (error) {
		return {
			ok: false,
			error: `Failed to launch trace viewer: ${errorMessage(error)}`,
		};
	}
}
