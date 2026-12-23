import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { t, withLanguage } from "@boathook/i18n";
import { CommandError, pluginError } from "@boathook/plugin-sdk";
import type { BrowserContext, Page } from "playwright";
import type { BrowserSettings } from "../browser/launch.ts";
import type { NetworkRuleStore } from "../browser/network-rules.ts";
import type { StealthOpts } from "../browser/stealth.ts";
import type { CommandConfig } from "../config/schema.ts";
import {
	idleShutdownCommand,
	instanceCommand,
	type Request,
	type Response,
	type ShutdownFailure,
	type ShutdownReceipt,
	serialiseResponse,
	shutdownCommand,
	type WireRequest,
} from "../ipc/protocol.ts";
import { jsonResponse } from "../ipc/result.ts";
import {
	PluginDisposalError,
	type SessionPluginHost,
} from "../plugins/host.ts";
import { createLogger } from "../runtime/logger.ts";
import type { NavigationPlan } from "../session/navigation.ts";
import {
	createIdleTimer,
	type IdleTimer,
	stopDrainMs,
} from "../session/process.ts";
import type { ProcessRecord } from "../session/store.ts";
import type { createUsageClock } from "../session/usage.ts";
import { writeRecord } from "../storage/files.ts";
import { createSessionCommands, type RunCommand } from "./commands.ts";
import { CommandScheduler } from "./scheduler.ts";
import {
	type Connection,
	notStarted,
	readSocketRequest,
	type SessionSocket,
} from "./server.ts";
import {
	CommandSupervisor,
	drainGraceMs,
	type ExecuteCommand,
} from "./supervisor.ts";

export type ServerDeps = {
	sessionName: string;
	page: Page;
	context: BrowserContext;
	config: CommandConfig | null;
	token?: string;
	browserSettings?: BrowserSettings;
	stealth?: StealthOpts;
};

/**
 * Start a daemon socket server with injected dependencies.
 * This is the testable core — no browser launch.
 */
export type ServerOptions = {
	onExit?: (exitCode: number) => void;
	watchDeadline?: (deadline: number | undefined) => void;
	startupSignal?: AbortSignal;
	publish?: () => Promise<void>;
	usage?: Awaited<ReturnType<typeof createUsageClock>>;
	/** Enable persisted session-state restore/save for long-lived daemon runs. */
	statePath?: string;
	navigation?: NavigationPlan;
	pluginUrl?: string;
	networkRules?: Pick<NetworkRuleStore, "forPlugin">;
	plugins?: SessionPluginHost;
	readStatus?: () => Promise<Response>;
};

function disposalIssues(error: unknown): ShutdownFailure["issues"] {
	const issues: ShutdownFailure["issues"] = [];
	// Each nested AsyncDisposableStack can produce another SuppressedError.
	const pending = [error];
	while (pending.length) {
		const item = pending.pop();
		if (item instanceof SuppressedError)
			pending.push(item.error, item.suppressed);
		else if (item instanceof PluginDisposalError) {
			const { plugin, scope, tab } = item;
			issues.push({ code: "PLUGIN_DISPOSE_FAILED", plugin, scope, tab });
		}
	}
	return issues;
}

type ShutdownSettlement =
	| ShutdownReceipt
	| { error: CommandError; retry: true }
	| { error: CommandError; exitCode: number; report?: ShutdownFailure };

export async function startServer(
	deps: ServerDeps,
	lifecycle: {
		socket: SessionSocket;
		instance: ProcessRecord;
		release: () => Promise<void>;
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
	let idleExpired = false;
	function canAcceptCommands(): boolean {
		return acceptingCommands && !startupSignal?.aborted;
	}
	const supervisor = new CommandSupervisor({
		graceMs: drainGraceMs,
		watch: (deadline) => {
			if (canAcceptCommands())
				options?.watchDeadline?.(
					deadline === undefined
						? undefined
						: deadline + 2 * drainGraceMs + stopDrainMs,
				);
		},
		fail(error) {
			if (!canAcceptCommands()) return;
			logger.error(t("daemon.execute.commandCannotBeSafelyTerminatedSession"), {
				error: error instanceof Error ? error.message : undefined,
			});
			void shutdown({ saveTabs: false, exitCode: 1 });
		},
	});
	const scheduler = new CommandScheduler(supervisor.start, () => {
		if (canAcceptCommands()) {
			// Let the scheduler admit queued work before deciding the session is idle.
			if (idleExpired) queueMicrotask(stopIfIdle);
			runMemoryPressureMitigation(!scheduler.busy);
		}
	});
	function stopIfIdle() {
		if (idleExpired && canAcceptCommands() && !scheduler.busy) void shutdown();
	}
	let persistTimer: ReturnType<typeof setTimeout> | undefined;
	let persistInFlight = Promise.resolve();

	startupSignal?.throwIfAborted();

	function markUsed() {
		if (canAcceptCommands()) {
			idleExpired = false;
			idleTimer?.reset();
		}
		options?.usage?.touch();
	}
	const commands = createSessionCommands(deps, { ...options, markUsed }, () => {
		scheduleSessionStatePersist();
		scheduler.targetsChanged();
	});
	await commands.restore();

	function persistTabState(): Promise<void> {
		if (!statePath) return Promise.resolve();
		const snapshot = commands.snapshot();
		const writing = persistInFlight.then(() =>
			writeRecord(statePath, snapshot),
		);
		persistInFlight = writing.catch((error: unknown) => {
			logger.warn(t("daemon.execute.failedPersistSessionState"), {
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
		logger.warn(t("daemon.execute.memoryPressureDetectedApplyingMitigation"), {
			currentRssMb,
			limitRssMb: maxRssMb,
		});
		commands.clearMemory(allowRefClear);
		if (!allowRefClear) {
			logger.debug(t("daemon.execute.skippingRefClearDuringActiveCommand"), {
				busy: scheduler.busy,
			});
		}
		if (typeof global.gc === "function") {
			global.gc();
		}
	}

	async function drainCommands(waitForActive: boolean): Promise<boolean> {
		scheduler.cancelPending();
		supervisor.cancelAll();
		idleTimer?.clear();
		if (persistTimer) {
			clearTimeout(persistTimer);
			persistTimer = undefined;
		}
		const drained =
			!waitForActive || (await scheduler.waitForActiveRequests(stopDrainMs));
		if (!drained)
			logger.warn(
				t("daemon.execute.sessionShutdownWaitingCurrentCommandTimeout"),
				{ timeoutMs: stopDrainMs },
			);
		return drained;
	}

	async function settleShutdown(
		saveTabs: boolean,
		exitCode: number,
		canRetry: boolean,
	): Promise<ShutdownSettlement> {
		const drained = await drainCommands(saveTabs);
		const graceful =
			saveTabs && drained && context.browser?.()?.isConnected() !== false;
		let checkpoint: ShutdownReceipt["checkpoint"] = "retained";
		let failure: CommandError | undefined;
		if (graceful && statePath) {
			try {
				await persistTabState();
				checkpoint = "saved";
			} catch {
				failure = new CommandError(
					"STOP_FAILED",
					t("daemon.execute.failedSaveTabLabelPleaseCheck"),
				);
				if (canRetry) return { error: failure, retry: true };
			}
		}
		try {
			await using ownership = new AsyncDisposableStack();
			ownership.defer(lifecycle.release);
			try {
				await persistInFlight;
				if (graceful) await commands.close();
			} finally {
				await onShutdown(graceful);
			}
			if (graceful && !failure && exitCode === 0) {
				try {
					await options?.usage?.save();
				} catch (error) {
					logger.error(t("daemon.execute.failedSaveSessionSLastUsage"), {
						error: String(error),
					});
					failure = new CommandError(
						"STOP_FAILED",
						t("daemon.execute.sessionStoppedAndLastUsageTime"),
					);
				}
			}
		} catch (error) {
			logger.error(t("daemon.execute.sessionCloseFailed"), {
				error: String(error),
			});
			const issues = disposalIssues(error);
			return {
				error: new CommandError(
					"STOP_FAILED",
					issues.length
						? t("daemon.execute.pluginCleanupFailedPleaseCheckDaemon", {
								issues: issues
									.map(({ plugin, scope, tab }) =>
										[plugin, scope, tab].filter(Boolean).join("/"),
									)
									.join("、"),
							})
						: t("daemon.execute.sessionCleanupFailedPleaseCheckDaemon"),
				),
				exitCode: 1,
				report: issues.length ? { checkpoint, issues } : undefined,
			};
		}
		if (failure || exitCode !== 0) {
			return {
				error:
					failure ??
					new CommandError(
						"STOP_FAILED",
						t("daemon.execute.sessionCloseFailed"),
					),
				exitCode: exitCode || 1,
			};
		}
		return { checkpoint };
	}

	let shutdownPromise: Promise<void> | undefined;
	function shutdown({
		saveTabs = true,
		exitCode = 0,
		acknowledge,
	}: {
		saveTabs?: boolean;
		exitCode?: number;
		acknowledge?: (response: Response) => Promise<void>;
	} = {}) {
		if (shutdownPromise) return shutdownPromise;
		acceptingCommands = false;
		// Only an in-flight command needs a hard limit. Idle shutdown must
		// never turn a slow checkpoint or plugin cleanup into a forced stop.
		if (scheduler.busy)
			options?.watchDeadline?.(
				performance.now() + (saveTabs ? 2 : 1) * stopDrainMs,
			);
		shutdownPromise = Promise.resolve()
			.then(() => settleShutdown(saveTabs, exitCode, acknowledge !== undefined))
			.then(async (settlement) => {
				const retry = "retry" in settlement;
				if (retry) {
					options?.watchDeadline?.(undefined);
					shutdownPromise = undefined;
					acceptingCommands = true;
					idleTimer?.reset();
				}
				try {
					await acknowledge?.(
						"error" in settlement
							? {
									...pluginError(settlement.error),
									...("report" in settlement &&
										settlement.report && {
											report: jsonResponse(settlement.report),
										}),
								}
							: jsonResponse(settlement),
					);
				} finally {
					if (!retry)
						options?.onExit?.(
							"exitCode" in settlement ? settlement.exitCode : 0,
						);
				}
			});
		return shutdownPromise;
	}

	async function handleConnection(
		request: Request,
		run: RunCommand,
		execute: ExecuteCommand,
	): Promise<Response> {
		runMemoryPressureMitigation(false);

		try {
			const traceId = randomUUID();
			const startedAt = Date.now();
			const startCpu = process.cpuUsage();
			const requestLabel = request.cmd;
			logger.debug(t("daemon.execute.commandReceived"), {
				traceId,
				cmd: requestLabel,
			});

			const logCommandCompletion = (response: Response) => {
				const durationMs = Date.now() - startedAt;
				if (durationMs >= slowCommandMs) {
					const cpuDelta = process.cpuUsage(startCpu);
					const mem = process.memoryUsage();
					logger.warn(t("daemon.execute.slowCommandProfiled"), {
						traceId,
						cmd: requestLabel,
						durationMs,
						cpuUserMicros: cpuDelta.user,
						cpuSystemMicros: cpuDelta.system,
						rssMb: Math.round(mem.rss / 1024 / 1024),
						heapUsedMb: Math.round(mem.heapUsed / 1024 / 1024),
					});
				}
				logger.info(t("daemon.execute.commandResponse"), {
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

	startupSignal?.throwIfAborted();
	await persistTabState();
	startupSignal?.throwIfAborted();
	await options?.publish?.();
	startupSignal?.throwIfAborted();
	acceptingCommands = true;
	lifecycle.socket.serve(async (line, connection) => {
		try {
			const wire = readSocketRequest(line, token);
			await withLanguage(wire.language, () => runRequest(wire, connection));
		} catch (error) {
			await connection.send(serialiseResponse(pluginError(error)));
		}
	});

	async function runRequest(wire: WireRequest, connection: Connection) {
		try {
			const queueDeadline =
				wire.queueTimeout === undefined
					? undefined
					: performance.now() + wire.queueTimeout;
			if (wire.session !== undefined)
				throw new CommandError(
					"INVALID_SESSION_TARGET",
					t("daemon.execute.pleaseUseSessionNameInCli"),
				);
			// Instance identity stays available until the socket releases the profile.
			if (wire.command === instanceCommand) {
				connection.end(
					serialiseResponse(
						jsonResponse({
							...lifecycle.instance,
							activeCommand: supervisor.activeCommand,
							lastUsedAt: options?.usage?.lastUsedAt,
							...(options?.plugins?.restartRequired && {
								restartRequired: true,
							}),
						}),
					),
				);
				return;
			}
			if (!canAcceptCommands()) {
				await connection.send(serialiseResponse(notStarted()));
				return;
			}
			if (
				wire.command === shutdownCommand ||
				wire.command === idleShutdownCommand
			) {
				// Check activity and close admission in the same turn. A command may
				// have started or completed since the worker read the usage record.
				if (
					wire.command === idleShutdownCommand &&
					(scheduler.busy ||
						wire.input?.id !== lifecycle.instance.id ||
						!options?.usage?.lastUsedAt ||
						wire.input.lastUsedAt !== options.usage.lastUsedAt)
				) {
					await connection.send(serialiseResponse(notStarted()));
					return;
				}
				await shutdown({
					acknowledge: (response) =>
						connection.send(serialiseResponse(response)),
				});
				return;
			}
			const request = await commands.decode(wire);
			const plan = commands.plan(request);
			if ("response" in plan) {
				await connection.send(serialiseResponse(await plan.response));
				return;
			}
			const serve = (run: RunCommand) => async (execute: ExecuteCommand) => {
				if (!connection.isOpen()) return;
				const client = new AbortController();
				const disconnected = () => client.abort();
				connection.closed.addEventListener("abort", disconnected, {
					once: true,
				});
				try {
					await commands.replies.serve(
						!!request.json,
						(response) => {
							// A dialog handoff intentionally ends the initial CLI call.
							connection.closed.removeEventListener("abort", disconnected);
							return connection.send(serialiseResponse(response));
						},
						async (noticeDialog) =>
							canAcceptCommands()
								? handleConnection(
										request,
										(execution) =>
											run({
												...execution,
												noticeDialog,
												disconnected: client.signal,
											}),
										execute,
									)
								: notStarted(),
					);
				} finally {
					connection.closed.removeEventListener("abort", disconnected);
				}
			};
			const work =
				"select" in plan
					? {
							select: AsyncLocalStorage.bind(plan.select),
							bind: AsyncLocalStorage.bind((tabId: string) =>
								AsyncLocalStorage.bind(serve(plan.bind(tabId))),
							),
						}
					: { run: AsyncLocalStorage.bind(serve(plan.run)) };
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
	}
	if (canAcceptCommands())
		idleTimer = createIdleTimer(lifecycle.idleTimeoutMs, () => {
			idleExpired = true;
			stopIfIdle();
		});
	return { shutdown };
}
