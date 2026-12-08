import { randomUUID } from "node:crypto";
import type { PluginSessionContext } from "@boathook/plugin-sdk";
import type { BrowserContext, BrowserContextOptions, Page } from "playwright";
import type { StealthOpts } from "../browser/stealth.ts";
import type { CommandConfig } from "../config/schema.ts";
import { writeRecord } from "../files.ts";
import type { FlowSource } from "../flows/loader.ts";
import {
	type BatchRequest,
	isBatchRequest,
	type ProtocolResponse,
	type Request,
	type Response,
	serialiseResponse,
	shutdownCommand,
} from "../ipc/protocol.ts";
import { createLogger } from "../logger.ts";
import type { PluginRegistry } from "../plugins/loader.ts";
import type { NavigationPlan } from "../session/navigation.ts";
import { createIdleTimer, type LifecycleConfig } from "../session/process.ts";
import { createSessionCommands } from "./commands.ts";
import { CommandScheduler, dispatchRequest, notStarted } from "./dispatch.ts";
import { listenOnSocket, readSocketRequest } from "./server.ts";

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
	lifecycleConfig: LifecycleConfig,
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
	let activeCommands = 0;
	let acceptingCommands = false;
	const scheduler = new CommandScheduler(() => {
		if (acceptingCommands) idleTimer.reset();
	});
	let persistTimer: ReturnType<typeof setTimeout> | undefined;
	let persistInFlight: Promise<void> | undefined;

	await options?.prepareContext?.(context);
	startupSignal?.throwIfAborted();

	const commands = createSessionCommands(
		deps,
		options,
		scheduleSessionStatePersist,
	);
	await commands.restore();
	startupSignal?.throwIfAborted();

	async function flushSessionStatePersist(): Promise<void> {
		if (!statePath) return;
		const snapshot = commands.snapshot();
		const writing = (persistInFlight ?? Promise.resolve())
			.then(() => writeRecord(statePath, snapshot))
			.catch((error: unknown) => {
				logger.warn("Failed to persist session state", {
					error: error instanceof Error ? error.message : String(error),
				});
			})
			.finally(() => {
				if (persistInFlight === writing) persistInFlight = undefined;
			});
		persistInFlight = writing;
		await writing;
	}

	function scheduleSessionStatePersist(): void {
		if (!acceptingCommands) return;
		if (persistTimer) return;
		persistTimer = setTimeout(() => {
			persistTimer = undefined;
			void flushSessionStatePersist();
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
				activeCommands,
			});
		}
		if (typeof global.gc === "function") {
			global.gc();
		}
	}

	async function stopServer(saveTabs: boolean) {
		idleTimer.clear();
		if (persistTimer) {
			clearTimeout(persistTimer);
			persistTimer = undefined;
		}
		try {
			server.close();
			if (saveTabs && context.browser?.()?.isConnected() !== false)
				await flushSessionStatePersist();
			await persistInFlight;
		} finally {
			await onShutdown();
		}
	}

	let shutdownPromise: Promise<void> | undefined;
	function shutdown({ saveTabs = true, exitCode = 0 } = {}) {
		if (shutdownPromise) return shutdownPromise;
		acceptingCommands = false;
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
		idleTimer.reset();
		activeCommands++;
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

			const response = await dispatchRequest(parsedRequest, (request) => {
				if (!acceptingCommands) return Promise.resolve(notStarted());
				return scheduler.execute(
					(deadline) => commands.run(request, deadline),
					commands.deadline(request),
				);
			});
			logCommandCompletion(response);
			return reply(
				serialiseResponse(response),
				response.ok &&
					!isBatchRequest(parsedRequest) &&
					parsedRequest.cmd === shutdownCommand,
			);
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			return reply(serialiseResponse({ ok: false, error: message }));
		} finally {
			activeCommands = Math.max(0, activeCommands - 1);
			if (activeCommands === 0 && !scheduler.busy) {
				runMemoryPressureMitigation(true);
			}
		}
	}

	const server = await listenOnSocket(
		lifecycleConfig.socketPath,
		async (line, connection) => {
			if (!acceptingCommands) {
				await connection.send(serialiseResponse(notStarted()));
				return;
			}
			try {
				const request = readSocketRequest(
					line,
					commands.pluginCommandNames,
					token,
				);
				async function runRequest() {
					if (!connection.isOpen()) return;
					if (!acceptingCommands) {
						await connection.send(serialiseResponse(notStarted()));
						return;
					}
					const result = await handleConnection(request);
					if (result.shouldShutdown) {
						connection.end(result.responseStr);
						await shutdown();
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
		},
	);
	try {
		startupSignal?.throwIfAborted();
		await flushSessionStatePersist();
		await options?.publish?.();
	} catch (error) {
		server.close();
		throw error;
	}
	const idleTimer = createIdleTimer(lifecycleConfig, () => {
		if (activeCommands > 0 || scheduler.busy) idleTimer.reset();
		else void shutdown();
	});
	acceptingCommands = true;
	return { shutdown };
}
