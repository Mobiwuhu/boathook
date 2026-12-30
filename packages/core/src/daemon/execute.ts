import { AsyncLocalStorage } from "node:async_hooks";
import { t, withLanguage } from "@boathook/i18n";
import { CommandError, isCommandError } from "@boathook/plugin-sdk";
import type { BrowserContext, Page } from "playwright";
import type { NetworkRuleStore } from "../browser/network-rules.ts";
import type { StealthOpts } from "../browser/stealth.ts";
import { timingsForCommand } from "../commands/call.ts";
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
import { errorResponse, jsonResponse } from "../ipc/result.ts";
import {
	PluginDisposalError,
	type SessionPluginHost,
} from "../plugins/host.ts";
import type { ActionSink } from "../runtime/action.ts";
import { createLogger } from "../runtime/logger.ts";
import { ClientDisconnected, remainingMs } from "../runtime/timeout.ts";
import { recordFinalEvent, sessionEventData } from "../session/events.ts";
import type { NavigationPlan } from "../session/navigation.ts";
import {
	createIdleTimer,
	type IdleTimer,
	stopDrainMs,
} from "../session/process.ts";
import type { ProcessRecord } from "../session/store.ts";
import type { TabSnapshot } from "../session/tab-state.ts";
import type { createUsageClock } from "../session/usage.ts";
import type { ActionProgress } from "./action-result.ts";
import { createTabCheckpoint, type PersistTabs } from "./checkpoint.ts";
import { commandLogger } from "./command-log.ts";
import { createSessionCommands, type RunCommand } from "./commands.ts";
import { CommandScheduler } from "./scheduler.ts";
import {
	type Connection,
	notStarted,
	readSocketRequest,
	type SessionSocket,
} from "./server.ts";
import { CommandSupervisor, type ExecuteCommand } from "./supervisor.ts";

const commandWatchdogGraceMs = 10_000;

export type ServerDeps = {
	sessionName: string;
	page: Page;
	context: BrowserContext;
	config: CommandConfig | null;
	token?: string;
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
	publish?: (tabs: TabSnapshot) => Promise<void>;
	checkpoint?: PersistTabs;
	usage?: ReturnType<typeof createUsageClock>;
	navigation?: NavigationPlan;
	networkRules?: Pick<NetworkRuleStore, "forPlugin">;
	plugins?: SessionPluginHost;
	actionSinks?: readonly ActionSink[];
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
	const logger = createLogger();
	const { id: instanceId } = lifecycle.instance;
	const maxRssMb = Number.parseInt(process.env.BOATHOOK_MAX_RSS_MB ?? "0", 10);
	let acceptingCommands = false;
	let idleTimer: IdleTimer | undefined;
	let idleExpired = false;
	function canAcceptCommands(): boolean {
		return acceptingCommands && !startupSignal?.aborted;
	}
	const supervisor = new CommandSupervisor((deadline) => {
		// Only the independent watchdog can detect a starved event loop.
		if (canAcceptCommands())
			options?.watchDeadline?.(
				deadline === undefined ? undefined : deadline + commandWatchdogGraceMs,
			);
	});
	const scheduler = new CommandScheduler(supervisor.start, () => {
		if (canAcceptCommands()) {
			// Let the scheduler admit queued work before deciding the session is idle.
			if (idleExpired) queueMicrotask(stopIfIdle);
			runMemoryPressureMitigation(!scheduler.busy);
		}
	});
	function stopIfIdle() {
		if (idleExpired && canAcceptCommands() && !scheduler.busy)
			void shutdown({ reason: "idle" });
	}
	startupSignal?.throwIfAborted();

	function markUsed() {
		if (canAcceptCommands()) {
			idleExpired = false;
			idleTimer?.reset();
		}
		options?.usage?.touch();
	}
	const commands = createSessionCommands(
		deps,
		{
			plugins: options?.plugins,
			navigation: options?.navigation,
			networkRules: options?.networkRules,
			markUsed,
			onStalled: () => scheduler.cancelPending(),
		},
		() => scheduler.targetsChanged(),
		() => {
			if (canAcceptCommands()) tabCheckpoint?.schedule();
		},
	);
	const traceCommand = commandLogger(logger, instanceId, [
		commands.bindVideoAction,
		...(options?.actionSinks ?? []).map((sink) => () => sink),
	]);
	await commands.restore();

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
		tabCheckpoint?.cancel();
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
		canRetry: boolean,
		retainCheckpoint: boolean,
	): Promise<ShutdownSettlement> {
		const drained = await drainCommands(saveTabs);
		const graceful =
			saveTabs && drained && context.browser?.()?.isConnected() !== false;
		let checkpoint: ShutdownReceipt["checkpoint"] = "retained";
		let failure: CommandError | undefined;
		if (graceful && tabCheckpoint && !retainCheckpoint) {
			try {
				await tabCheckpoint.save();
				checkpoint = "saved";
			} catch (error) {
				failure =
					isCommandError(error) && error.code === "STORAGE_BUSY"
						? error
						: new CommandError(
								"STOP_FAILED",
								t("daemon.execute.failedSaveTabLabelPleaseCheck"),
							);
				if (canRetry) return { error: failure, retry: true };
			}
		}
		try {
			await using ownership = new AsyncDisposableStack();
			ownership.defer(lifecycle.release);
			let clean = false;
			// Publish only after browser cleanup, while the socket still excludes
			// the retention worker. A failed close starts a fresh idle interval.
			ownership.defer(async () => {
				if (retainCheckpoint) return;
				try {
					if (!clean) options?.usage?.touch();
					await options?.usage?.save();
				} catch (error) {
					logger.error(t("daemon.execute.failedSaveSessionSLastUsage"), {
						error: String(error),
					});
					failure ??= new CommandError(
						"STOP_FAILED",
						t("daemon.execute.sessionStoppedAndLastUsageTime"),
					);
				}
			});
			try {
				await tabCheckpoint?.drain();
				if (graceful) await commands.close();
			} finally {
				await onShutdown(graceful);
			}
			clean = graceful && !failure;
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
		if (failure || !saveTabs) {
			return {
				error:
					failure ??
					new CommandError(
						"STOP_FAILED",
						t("daemon.execute.sessionCloseFailed"),
					),
				exitCode: 1,
			};
		}
		return { checkpoint };
	}

	let shutdownPromise: Promise<void> | undefined;
	function shutdown({
		reason = "request",
		retainCheckpoint = false,
		acknowledge,
	}: {
		reason?: "signal" | "request" | "idle" | "chrome-disconnected";
		retainCheckpoint?: boolean;
		acknowledge?: (response: Response) => Promise<void>;
	} = {}) {
		if (shutdownPromise) return shutdownPromise;
		const saveTabs = reason !== "chrome-disconnected";
		logger.info(
			t("daemon.execute.shutdown"),
			sessionEventData(instanceId, { event: "stopping", reason }),
		);
		acceptingCommands = false;
		// Only an in-flight command needs a hard limit. Idle shutdown must
		// never turn a slow checkpoint or plugin cleanup into a forced stop.
		if (scheduler.busy)
			options?.watchDeadline?.(
				performance.now() + (saveTabs ? 2 : 1) * stopDrainMs,
			);
		shutdownPromise = Promise.resolve()
			.then(() =>
				settleShutdown(saveTabs, acknowledge !== undefined, retainCheckpoint),
			)
			.then(async (settlement) => {
				const retry = "retry" in settlement;
				recordFinalEvent(
					instanceId,
					retry
						? { event: "stop-rejected" }
						: { event: "stopped", reason, ok: !("error" in settlement) },
				);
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
									...errorResponse(settlement.error),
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
		executionMs: number,
		trace: ReturnType<typeof traceCommand>,
		run: RunCommand,
		execute: ExecuteCommand,
	): Promise<Response> {
		if (!canAcceptCommands()) {
			trace.notStarted();
			return notStarted();
		}
		runMemoryPressureMitigation(false);
		const complete = trace.start();
		try {
			return complete(
				await execute(request.cmd, run, executionMs, trace.cleanup),
			);
		} catch (error) {
			return complete(errorResponse(error));
		}
	}

	startupSignal?.throwIfAborted();
	let initial: TabSnapshot | undefined;
	if (options?.publish) {
		initial = commands.snapshot();
		await options.publish(initial);
		startupSignal?.throwIfAborted();
	}
	const tabCheckpoint = options?.checkpoint
		? createTabCheckpoint(
				options.checkpoint,
				commands.snapshot,
				(error) => {
					logger.warn(t("daemon.execute.failedPersistSessionState"), {
						error: error instanceof Error ? error.message : String(error),
					});
				},
				initial,
			)
		: undefined;
	acceptingCommands = true;
	lifecycle.socket.serve(async (line, connection) => {
		try {
			const wire = readSocketRequest(line, token);
			await withLanguage(wire.language, () => runRequest(wire, connection));
		} catch (error) {
			await connection.send(serialiseResponse(errorResponse(error)));
		}
	});

	async function runRequest(wire: WireRequest, connection: Connection) {
		let action: ActionProgress | undefined;
		const receipt = (response: Response) =>
			action?.receipt(response) ?? response;
		try {
			const receivedAt = performance.now();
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
							...supervisor.activity,
							queued: scheduler.queued,
							configurationUpdate: options?.plugins?.configurationUpdate,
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
				const retainCheckpoint =
					wire.command === shutdownCommand &&
					wire.input?.retainCheckpoint === true;
				if (
					(retainCheckpoint && wire.input?.id !== lifecycle.instance.id) ||
					(wire.command === idleShutdownCommand &&
						(scheduler.busy ||
							wire.input?.id !== lifecycle.instance.id ||
							!options?.usage?.lastUsedAt ||
							wire.input.lastUsedAt !== options.usage.lastUsedAt))
				) {
					await connection.send(serialiseResponse(notStarted()));
					return;
				}
				await shutdown({
					reason: wire.command === idleShutdownCommand ? "idle" : "request",
					retainCheckpoint,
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
			action = plan.action;
			// A stalled configuration writer retains the session reservation.
			// Check before queueing as well as on admission after a queued write.
			options?.plugins?.requireHealthyConfiguration();
			const { queueMs, executionMs } = timingsForCommand(
				wire,
				deps.config?.timeout,
			);
			const trace = traceCommand(request.cmd);
			const serve = (run: RunCommand) => async (execute: ExecuteCommand) => {
				if (!connection.isOpen()) return trace.notStarted();
				const client = new AbortController();
				const disconnected = () => client.abort(new ClientDisconnected());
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
							handleConnection(
								request,
								executionMs,
								trace,
								(execution) =>
									run({
										...execution,
										noticeDialog,
										bindAction: (target, effect) =>
											trace.bindAction({ target, effect, step: request.step }),
										signal: AbortSignal.any([execution.signal, client.signal]),
									}),
								execute,
							).then(receipt),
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
					: { check: plan.check, run: AsyncLocalStorage.bind(serve(plan.run)) };

			const started = await scheduler
				.enqueue(
					work,
					remainingMs(receivedAt + queueMs),
					connection.closed,
					wire.command,
				)
				.catch((error: unknown) => {
					trace.notStarted();
					throw error;
				});
			if (!started) {
				trace.notStarted();
				options?.plugins?.requireHealthyConfiguration();
				await connection.send(serialiseResponse(receipt(notStarted())));
			}
		} catch (error) {
			await connection.send(serialiseResponse(receipt(errorResponse(error))));
		}
	}
	if (canAcceptCommands())
		idleTimer = createIdleTimer(lifecycle.idleTimeoutMs, () => {
			idleExpired = true;
			stopIfIdle();
		});
	return { shutdown };
}
