import { randomUUID } from "node:crypto";
import { CommandError, pluginError } from "@boathook/plugin-sdk";
import type { BrowserContext, BrowserContextOptions, Page } from "playwright";
import type { NetworkRuleStore } from "../browser/network-rules.ts";
import type { CommandConfig } from "../config/schema.ts";
import {
	instanceCommand,
	type Request,
	type Response,
	serialiseResponse,
	shutdownCommand,
} from "../ipc/protocol.ts";
import { jsonResponse } from "../ipc/result.ts";
import type { SessionPluginHost } from "../plugins/host.ts";
import { createLogger } from "../runtime/logger.ts";
import type { NavigationPlan } from "../session/navigation.ts";
import {
	createIdleTimer,
	type IdleTimer,
	stopDrainMs,
} from "../session/process.ts";
import type { ProcessRecord } from "../session/store.ts";
import { writeRecord } from "../storage/files.ts";
import { createSessionCommands, type RunCommand } from "./commands.ts";
import {
	CommandScheduler,
	type ExecuteCommand,
	notStarted,
} from "./scheduler.ts";
import { readSocketRequest, type SessionSocket } from "./server.ts";

export type ServerDeps = {
	sessionName: string;
	page: Page;
	context: BrowserContext;
	config: CommandConfig | null;
	token?: string;
	/** Resolved proxy config for isolated role browsers. */
	proxyConfig?: BrowserContextOptions["proxy"];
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
	pluginUrl?: string;
	networkRules?: Pick<NetworkRuleStore, "forPlugin">;
	plugins?: SessionPluginHost;
	readStatus?: () => Promise<Response>;
};

export async function startServer(
	deps: ServerDeps,
	lifecycle: {
		socket: SessionSocket;
		instance: ProcessRecord;
		idleTimeoutMs: number;
	},
	onShutdown: (drained: boolean) => Promise<void>,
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
			runMemoryPressureMitigation(!scheduler.busy);
		}
	});
	let persistTimer: ReturnType<typeof setTimeout> | undefined;
	let persistInFlight = Promise.resolve();

	startupSignal?.throwIfAborted();

	const commands = createSessionCommands(deps, options, () => {
		scheduleSessionStatePersist();
		scheduler.targetsChanged();
	});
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
		scheduler.cancelAll();
		idleTimer?.clear();
		if (persistTimer) {
			clearTimeout(persistTimer);
			persistTimer = undefined;
		}
		const drained =
			!waitForActive || (await scheduler.waitForActiveRequests(stopDrainMs));
		if (!drained)
			logger.warn("会话关停等待当前命令超时。", { timeoutMs: stopDrainMs });
		return drained;
	}

	type AcknowledgeStop = (response: Response) => Promise<void>;
	let shutdownPromise: Promise<void> | undefined;
	function shutdown({
		saveTabs = true,
		exitCode = 0,
		acknowledge,
	}: {
		saveTabs?: boolean;
		exitCode?: number;
		acknowledge?: AcknowledgeStop;
	} = {}) {
		if (shutdownPromise) return shutdownPromise;
		shutdownPromise = (async () => {
			const drained = await closeServer(saveTabs);
			if (saveTabs && drained && context.browser?.()?.isConnected() !== false) {
				try {
					await persistTabState();
				} catch {
					if (acknowledge) {
						shutdownPromise = undefined;
						acceptingCommands = true;
						idleTimer?.reset();
						await acknowledge({
							ok: false,
							code: "STOP_FAILED",
							error: "保存标签页失败。请检查会话目录和 daemon.log 后重试。",
						});
						return;
					}
					exitCode = 1;
				}
			}
			try {
				try {
					await acknowledge?.({ ok: true, data: "Daemon stopped." });
					await persistInFlight;
					if (saveTabs && drained) await commands.close();
				} finally {
					await onShutdown(saveTabs && drained);
				}
			} catch (error) {
				logger.error("会话关闭失败。", { error: String(error) });
				exitCode = 1;
			}
			options?.onExit?.(exitCode);
		})();
		return shutdownPromise;
	}

	async function handleConnection(
		request: Request,
		run: RunCommand,
		execute: ExecuteCommand,
	): Promise<Response> {
		idleTimer?.reset();
		runMemoryPressureMitigation(false);

		try {
			const traceId = randomUUID();
			const startedAt = Date.now();
			const startCpu = process.cpuUsage();
			const requestLabel = request.cmd;
			logger.debug("Command received", {
				traceId,
				cmd: requestLabel,
			});

			const logCommandCompletion = (response: Response) => {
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

			const response = await execute(
				request.cmd,
				run,
				commands.deadline(request),
			).catch(pluginError);
			logCommandCompletion(response);
			return response;
		} catch (error) {
			return pluginError(error);
		}
	}

	lifecycle.socket.serve(async (line, connection) => {
		if (!canAcceptCommands()) {
			await connection.send(serialiseResponse(notStarted()));
			return;
		}
		try {
			const request = readSocketRequest(line, token);
			const queueDeadline =
				request.queueTimeout === undefined
					? undefined
					: performance.now() + request.queueTimeout;
			if (request.session !== undefined)
				throw new CommandError(
					"INVALID_SESSION_TARGET",
					"请在 CLI 中用 --session NAME 选择受管会话。",
				);
			// A busy command queue must not hide the identity of a live instance.
			if (request.cmd === instanceCommand) {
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
			if (request.cmd === shutdownCommand) {
				await shutdown({
					acknowledge: (response) =>
						connection.send(serialiseResponse(response)),
				});
				return;
			}
			const plan = commands.plan(request);
			if ("response" in plan) {
				idleTimer?.reset();
				await connection.send(serialiseResponse(await plan.response));
				return;
			}
			const serve = (run: RunCommand) => async (execute: ExecuteCommand) => {
				if (!connection.isOpen()) return;
				const response = canAcceptCommands()
					? await handleConnection(request, run, execute)
					: notStarted();
				await connection.send(serialiseResponse(response));
			};
			const work =
				"select" in plan
					? {
							select: plan.select,
							bind: (tabId: string) => serve(plan.bind(tabId)),
						}
					: { run: serve(plan.run) };
			const handoff = plan.handoff;
			const delegated = handoff && new AbortController();
			const closed = delegated
				? AbortSignal.any([connection.closed, delegated.signal])
				: connection.closed;
			let answering: Promise<void> | undefined;
			function onOwnership() {
				if (
					!handoff ||
					!canAcceptCommands() ||
					closed.aborted ||
					(queueDeadline !== undefined && performance.now() >= queueDeadline)
				)
					return;
				// Transfer this exact reply to the operation that now owns its wait.
				answering = handoff
					.reply()
					.catch(pluginError)
					.then((response) => connection.send(serialiseResponse(response)));
				delegated?.abort();
			}
			handoff?.ownership.addEventListener("abort", onOwnership, { once: true });
			try {
				const started = await scheduler.enqueue(
					work,
					queueDeadline === undefined
						? undefined
						: Math.max(0, queueDeadline - performance.now()),
					closed,
				);
				if (answering) await answering;
				else if (!started)
					await connection.send(serialiseResponse(notStarted()));
			} finally {
				handoff?.ownership.removeEventListener("abort", onOwnership);
			}
		} catch (error) {
			await connection.send(serialiseResponse(pluginError(error)));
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
