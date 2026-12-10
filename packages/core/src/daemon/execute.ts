import { randomUUID } from "node:crypto";
import type { PluginSessionContext } from "@boathook/plugin-sdk";
import type { BrowserContext, BrowserContextOptions, Page } from "playwright";
import type { StealthOpts } from "../browser/stealth.ts";
import type { CommandConfig } from "../config/schema.ts";
import type { FlowSource } from "../flows/loader.ts";
import {
	type BatchRequest,
	instanceCommand,
	isBatchRequest,
	type ProtocolResponse,
	type Request,
	type Response,
	serialiseResponse,
	shutdownCommand,
} from "../ipc/protocol.ts";
import { jsonResponse } from "../ipc/result.ts";
import type { PluginRegistry } from "../plugins/loader.ts";
import { createLogger } from "../runtime/logger.ts";
import type { NavigationPlan } from "../session/navigation.ts";
import { createIdleTimer, type IdleTimer } from "../session/process.ts";
import type { ProcessRecord } from "../session/store.ts";
import { writeRecord } from "../storage/files.ts";
import { createSessionCommands } from "./commands.ts";
import { dispatchRequest } from "./dispatch.ts";
import { CommandScheduler, notStarted } from "./scheduler.ts";
import { readSocketRequest, type SessionSocket } from "./server.ts";

const shutdownGraceMs = 5_000;

export type ServerDeps = {
	page: Page;
	context: BrowserContext;
	config: CommandConfig | null;
	stealthOpts?: StealthOpts;
	token?: string;
	/** Resolved proxy config for propagation to isolated contexts. */
	proxyConfig?: BrowserContextOptions["proxy"];
	/** Provenance map for flows (inline vs file-based). */
	flowSources?: Map<string, FlowSource>;
	/** Validation errors encountered when loading flow files. */
	flowLoadErrors?: string[];
	reloadFlows?: () => void;
};

/**
 * Start a daemon socket server with injected dependencies.
 * This is the testable core — no browser launch.
 */
export type ServerOptions = {
	onExit?: (exitCode: number) => void;
	startupSignal?: AbortSignal;
	publish?: () => Promise<void>;
	/** Enable persisted session-state restore/save for long-lived daemon runs. */
	statePath?: string;
	navigation?: NavigationPlan;
	registry?: PluginRegistry;
	sessionCommands?: ReadonlyMap<
		string,
		import("../plugins/registry.ts").SessionPluginCommand
	>;
	readStatus?: () => Promise<Response>;
	pluginContext?: (id: string) => PluginSessionContext | undefined;
	prepareContext?: (context: BrowserContext) => Promise<void>;
	preparePage?: (page: Page) => Promise<void>;
};

export async function startServer(
	deps: ServerDeps,
	lifecycle: {
		socket: SessionSocket;
		instance: ProcessRecord;
		idleTimeoutMs: number;
	},
	onShutdown: () => Promise<void>,
	options?: ServerOptions,
) {
	const { context, token } = deps;
	const startupSignal = options?.startupSignal;
	const statePath = options?.statePath;
	const logger = createLogger();
	const slowCommandMs = Number.parseInt(
		process.env.BOATHOOK_SLOW_COMMAND_MS ?? "750",
		10,
	);
	const maxRssMb = Number.parseInt(process.env.BOATHOOK_MAX_RSS_MB ?? "0", 10);
	let acceptingCommands = false;
	let idleTimer: IdleTimer | undefined;
	function canAcceptCommands(): boolean {
		return acceptingCommands && !startupSignal?.aborted;
	}
	const scheduler = new CommandScheduler(() => {
		if (canAcceptCommands()) {
			idleTimer?.reset();
			runMemoryPressureMitigation(true);
		}
	});
	let persistTimer: ReturnType<typeof setTimeout> | undefined;
	let persistInFlight = Promise.resolve();

	await options?.prepareContext?.(context);
	startupSignal?.throwIfAborted();

	const commands = createSessionCommands(
		deps,
		options,
		scheduleSessionStatePersist,
	);
	await commands.restore();
	startupSignal?.throwIfAborted();

	function persistTabState(): Promise<void> {
		if (!statePath) return Promise.resolve();
		const snapshot = commands.snapshot();
		const writing = persistInFlight.then(() =>
			writeRecord(statePath, snapshot),
		);
		persistInFlight = writing.catch((error: unknown) => {
			logger.warn("Failed to persist session state", {
				error: error instanceof Error ? error.message : String(error),
			});
		});
		return writing;
	}

	async function checkpointBeforeStop(): Promise<Response> {
		try {
			await persistTabState();
			return { ok: true, data: "Daemon stopped." };
		} catch {
			return {
				ok: false,
				code: "STOP_FAILED",
				error: "保存标签页失败。请检查会话目录和 daemon.log 后重试。",
			};
		}
	}

	function scheduleSessionStatePersist(): void {
		if (!canAcceptCommands()) return;
		if (persistTimer) return;
		persistTimer = setTimeout(() => {
			persistTimer = undefined;
			void persistTabState();
		}, 125);
	}

	function runMemoryPressureMitigation(allowRefClear: boolean) {
		if (!Number.isFinite(maxRssMb) || maxRssMb <= 0) return;
		const currentRssMb = Math.round(process.memoryUsage().rss / 1024 / 1024);
		if (currentRssMb < maxRssMb) return;
		logger.warn("Memory pressure detected, applying mitigation", {
			currentRssMb,
			limitRssMb: maxRssMb,
		});
		commands.clearMemory(allowRefClear);
		if (!allowRefClear) {
			logger.debug("Skipping ref clear during active command processing", {
				busy: scheduler.busy,
			});
		}
		if (typeof global.gc === "function") {
			global.gc();
		}
	}

	async function closeServer(waitForActive: boolean): Promise<boolean> {
		acceptingCommands = false;
		idleTimer?.clear();
		if (persistTimer) {
			clearTimeout(persistTimer);
			persistTimer = undefined;
		}
		const drained =
			!waitForActive || (await scheduler.waitForActiveRequest(shutdownGraceMs));
		if (!drained)
			logger.warn("会话关停等待当前命令超时。", { timeoutMs: shutdownGraceMs });
		return drained;
	}

	async function stopServer(saveTabs: boolean) {
		try {
			const drained = await closeServer(saveTabs);
			if (saveTabs && drained && context.browser?.()?.isConnected() !== false)
				await persistTabState();
			await persistInFlight;
		} finally {
			await onShutdown();
		}
	}

	let shutdownPromise: Promise<void> | undefined;
	function shutdown({ saveTabs = true, exitCode = 0 } = {}) {
		if (shutdownPromise) return shutdownPromise;
		shutdownPromise = stopServer(saveTabs).then(
			() => options?.onExit?.(exitCode),
			(error: unknown) => {
				logger.error("会话关闭失败。", { error: String(error) });
				options?.onExit?.(1);
			},
		);
		return shutdownPromise;
	}

	type ConnectionResult = { responseStr: string; shouldShutdown: boolean };
	function reply(
		responseStr: string,
		shouldShutdown = false,
	): ConnectionResult {
		return { responseStr, shouldShutdown };
	}

	async function handleConnection(
		parsedRequest: Request | BatchRequest,
	): Promise<ConnectionResult> {
		idleTimer?.reset();
		runMemoryPressureMitigation(false);

		try {
			const traceId = randomUUID();
			const startedAt = Date.now();
			const startCpu = process.cpuUsage();
			const requestLabel = isBatchRequest(parsedRequest)
				? "batch"
				: parsedRequest.cmd;
			logger.debug("Command received", {
				traceId,
				cmd: requestLabel,
			});

			const logCommandCompletion = (response: ProtocolResponse) => {
				const durationMs = Date.now() - startedAt;
				if (durationMs >= slowCommandMs) {
					const cpuDelta = process.cpuUsage(startCpu);
					const mem = process.memoryUsage();
					logger.warn("Slow command profiled", {
						traceId,
						cmd: requestLabel,
						durationMs,
						cpuUserMicros: cpuDelta.user,
						cpuSystemMicros: cpuDelta.system,
						rssMb: Math.round(mem.rss / 1024 / 1024),
						heapUsedMb: Math.round(mem.heapUsed / 1024 / 1024),
					});
				}
				logger.info("Command completed", {
					traceId,
					cmd: requestLabel,
					ok: response.ok,
					durationMs,
				});
			};

			const stopping =
				!isBatchRequest(parsedRequest) && parsedRequest.cmd === shutdownCommand;
			const response = await dispatchRequest(parsedRequest, (request) => {
				if (!canAcceptCommands()) return Promise.resolve(notStarted());
				if (stopping) return checkpointBeforeStop();
				return scheduler.execute(
					request.cmd,
					({ executionDeadline, signal }) =>
						commands.run(request, executionDeadline, signal),
					commands.deadline(request),
				);
			});
			logCommandCompletion(response);
			return reply(serialiseResponse(response), stopping && response.ok);
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			return reply(serialiseResponse({ ok: false, error: message }));
		}
	}

	lifecycle.socket.serve(async (line, connection) => {
		if (!canAcceptCommands()) {
			await connection.send(serialiseResponse(notStarted()));
			return;
		}
		try {
			const request = readSocketRequest(
				line,
				commands.pluginCommandNames,
				token,
			);
			// A busy command queue must not hide the identity of a live instance.
			if (!isBatchRequest(request) && request.cmd === instanceCommand) {
				connection.end(
					serialiseResponse(
						jsonResponse({
							...lifecycle.instance,
							activeCommand: scheduler.activeCommand,
						}),
					),
				);
				return;
			}
			async function runRequest() {
				if (!connection.isOpen()) return;
				if (!canAcceptCommands()) {
					await connection.send(serialiseResponse(notStarted()));
					return;
				}
				const result = await handleConnection(request);
				if (result.shouldShutdown) {
					connection.end(result.responseStr);
					void shutdown({ saveTabs: false });
					return;
				}
				await connection.send(result.responseStr);
			}
			if (!(await scheduler.enqueue(runRequest, request.queueTimeout)))
				await connection.send(serialiseResponse(notStarted()));
		} catch (error) {
			await connection.send(
				serialiseResponse({
					ok: false,
					error: error instanceof Error ? error.message : String(error),
				}),
			);
		}
	});
	try {
		startupSignal?.throwIfAborted();
		void persistTabState();
		await persistInFlight;
		startupSignal?.throwIfAborted();
		acceptingCommands = true;
		await options?.publish?.();
		startupSignal?.throwIfAborted();
	} catch (error) {
		await closeServer(context.browser?.()?.isConnected() !== false);
		await persistInFlight;
		throw error;
	}
	if (canAcceptCommands())
		idleTimer = createIdleTimer(lifecycle.idleTimeoutMs, () => {
			if (scheduler.busy) idleTimer?.reset();
			else void shutdown();
		});
	return { shutdown };
}
