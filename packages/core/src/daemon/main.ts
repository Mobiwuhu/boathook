import { rm } from "node:fs/promises";
import { join } from "node:path";
import { getLanguage, t, withLanguage } from "@boathook/i18n";
import { isCommandError } from "@boathook/plugin-sdk";
import driver from "playwright/package.json";
import { z } from "zod";
import { closeProfileBrowser } from "../browser/close.ts";
import { launchChrome } from "../browser/launch.ts";
import type { CommandConfig } from "../config/schema.ts";
import {
	commandTimeoutMs,
	launchSettings,
	requireLoginCheckFile,
} from "../config/session.ts";
import { createSessionPlugins } from "../plugins/host.ts";
import {
	chromeExecutable,
	compiledExecutable,
} from "../runtime/executables.ts";
import { createLogger } from "../runtime/logger.ts";
import { instanceArgument } from "../runtime/process-identity.ts";
import { recordFinalEvent, sessionEventData } from "../session/events.ts";
import { rotateProcessLog, useProcessLogStreams } from "../session/log.ts";
import { type LaunchPlan, launchPlanSchema } from "../session/navigation.ts";
import { prepareSessionDirectories, sessionPaths } from "../session/paths.ts";
import {
	browserStartTimeoutMs,
	daemonPrepareTimeoutMs,
	type StartupResult,
	startupCleanupTimeoutMs,
} from "../session/startup.ts";
import { requireSessionProfile, sessionSchema } from "../session/store.ts";
import { restoreTemplateAuthState } from "../session/template-source.ts";
import { createSessionWriter } from "./checkpoint.ts";
import { startServer } from "./execute.ts";
import { openSessionSocket } from "./server.ts";

const launchSchema = z.object({
	id: z.uuid(),
	language: z.enum(["en", "zh-CN"]),
	record: sessionSchema,
});

function signalStartup(result: StartupResult): void {
	if (!process.send)
		throw new Error(t("daemon.main.missingSessionStartupChannel"));
	process.send(result);
}

function signalStartupFailure(
	error: unknown,
	code: string,
	revision?: string,
): void {
	if (!process.connected) return;
	const failure = isCommandError(error) ? error : undefined;
	signalStartup({
		ok: false,
		code: failure?.code ?? code,
		revision,
		exitCode: failure?.exitCode ?? 1,
		error: error instanceof Error ? error.message : String(error),
	});
	process.disconnect?.();
}

async function awaitNavigation(signal: AbortSignal): Promise<LaunchPlan> {
	signal.throwIfAborted();
	const { promise, resolve, reject } = Promise.withResolvers<LaunchPlan>();
	const cancel = () => reject(signal.reason);
	function receive(message: unknown) {
		const result = launchPlanSchema.safeParse(message);
		if (result.success) resolve(result.data);
		else reject(new Error(t("daemon.main.invalidSessionNavigationParameters")));
	}
	try {
		signal.addEventListener("abort", cancel, { once: true });
		process.once("message", receive);
		signalStartup({ ok: true, phase: "prepared" });
		return await promise;
	} finally {
		signal.removeEventListener("abort", cancel);
		process.off("message", receive);
	}
}

// One small worker per daemon, no extra command processes. All active
// requests share the earliest hard deadline. Zero disarms the watchdog.
function createWatchdog(profile: string, marker: string, instanceId: string) {
	const clock = new BigInt64Array(new SharedArrayBuffer(8));
	const worker = new Worker(
		compiledExecutable
			? "/$bunfs/root/watchdog.js"
			: new URL("./watchdog.ts", import.meta.url),
		{ smol: true, ref: false },
	);
	worker.postMessage({
		clock,
		profile,
		marker,
		instanceId,
		language: getLanguage(),
	});
	return (deadline: number | undefined) => {
		const value =
			deadline === undefined
				? 0n
				: BigInt(Math.ceil(performance.timeOrigin + deadline));
		const current = Atomics.load(clock, 0);
		if (current === value) return;
		// A watchdog that has claimed the instance owns its final shutdown.
		if (
			current === -1n ||
			Atomics.compareExchange(clock, 0, current, value) !== current
		) {
			Atomics.wait(clock, 0, -1n, 1000);
			process.kill(process.pid, "SIGKILL");
		}
		Atomics.notify(clock, 0);
	};
}

export async function runSessionDaemon(version: string): Promise<void> {
	useProcessLogStreams([1, 2]);
	const launch = launchSchema.parse(JSON.parse(await Bun.stdin.text()));
	await withLanguage(launch.language, () => startDaemon(launch, version));
}

async function startDaemon(
	{ id, record }: z.infer<typeof launchSchema>,
	version: string,
) {
	const paths = sessionPaths(record.name);
	prepareSessionDirectories(paths);
	const logger = createLogger();
	const { config: settings } = record;
	const { environments, artifacts, browser: options, projectDir } = settings;
	const { headed, idleTimeout } = launchSettings(settings);
	const config: CommandConfig = {
		environments,
		artifacts,
		timeout: commandTimeoutMs(settings),
		projectDir,
	};
	const browserSettings = {
		proxy: options?.proxy?.enabled ? options.proxy : undefined,
		args: options?.args,
		serviceWorkers: options?.serviceWorkers,
	};
	const instance = { id, pid: process.pid, socketPath: paths.socketPath };
	const marker = instanceArgument(paths.socketPath, id);
	const watchDeadline = createWatchdog(paths.profilePath, marker, id);

	const startup = new AbortController();
	let daemon: Awaited<ReturnType<typeof startServer>> | undefined;
	type StopReason = "signal" | "chrome-disconnected";
	let pendingShutdown: StopReason | undefined;
	function cancelStartup(reason: string) {
		if (startup.signal.aborted) return;
		startup.abort(new Error(reason));
		watchDeadline(performance.now() + startupCleanupTimeoutMs);
	}
	function terminate(reason: StopReason, message: string) {
		if (daemon) void daemon.shutdown({ reason });
		else {
			pendingShutdown ??= reason;
			cancelStartup(message);
		}
	}
	const onSignal = () =>
		terminate("signal", t("daemon.main.sessionStartupWasCancelled"));
	const onLauncherExit = () =>
		cancelStartup(t("daemon.main.sessionStartupWasCancelled"));
	// A verified emergency stop cannot depend on reading or writing SQLite.
	const preserveCheckpoint = () =>
		daemon
			? void daemon.shutdown({ reason: "signal", retainCheckpoint: true })
			: onSignal();
	process.on("SIGUSR2", preserveCheckpoint);
	const signals = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
	for (const signal of signals) process.on(signal, onSignal);
	process.once("disconnect", onLauncherExit);

	// Keep the instance published until the browser and its usage checkpoint
	// have settled. A new daemon can take over as soon as the socket closes.
	const owner = new AsyncDisposableStack();
	owner.defer(() => {
		process.off("SIGUSR2", preserveCheckpoint);
		for (const signal of signals) process.off(signal, onSignal);
		process.off("disconnect", onLauncherExit);
	});
	let browser: Awaited<ReturnType<typeof launchChrome>> | undefined;
	let browserClosed = false;
	function onDisconnect() {
		logger.error(
			t("daemon.main.chromeDisconnectedClosingSession"),
			sessionEventData(id, { event: "chrome-disconnected" }),
		);
		terminate(
			"chrome-disconnected",
			t("daemon.main.chromeDisconnectedBeforeSessionWasReady"),
		);
	}
	async function closeBrowser(expectConnected = true) {
		if (!browser || browserClosed) return;
		const connection = browser.context.browser();
		connection?.off("disconnected", onDisconnect);
		const disconnected = connection?.isConnected() === false;
		await closeProfileBrowser(browser.context, paths.profilePath);
		browserClosed = true;
		if (expectConnected && disconnected)
			throw new Error(
				t("daemon.main.chromeUnexpectedlyDisconnectedDuringSessionShutdown"),
			);
	}
	const resources = new AsyncDisposableStack();
	resources.defer(closeBrowser);
	async function release() {
		try {
			await resources.disposeAsync();
		} finally {
			await owner.disposeAsync();
		}
	}
	function watchStartup(budget: number, phase: string) {
		startup.signal.throwIfAborted();
		logger.debug(t("daemon.main.sessionStartupPhase"), { phase });
		watchDeadline(performance.now() + budget + startupCleanupTimeoutMs);
	}

	let failureCode = "INVALID_PLUGIN";
	let startupRevision: string | undefined;
	try {
		if (!process.connected) onLauncherExit();
		watchStartup(daemonPrepareTimeoutMs, "prepare-plugins");
		await requireLoginCheckFile(settings.login);
		const plugins = await createSessionPlugins(settings, async (config) => {
			writer.replace({ ...record, config });
		});
		resources.defer(plugins.cleanup);
		failureCode = "START_FAILED";
		watchStartup(browserStartTimeoutMs, "wait-for-navigation");
		const { navigation, previous } = await awaitNavigation(startup.signal);
		// A restart can stop the previous browser during preparation. Recheck before claiming its revision.
		if (previous) requireSessionProfile(paths.profilePath);
		watchStartup(browserStartTimeoutMs, "open-session-socket");
		const socket = await openSessionSocket(paths.socketPath);
		owner.defer(socket.close);
		owner.defer(await rotateProcessLog(paths.logPath, [1, 2]));

		owner.defer(async () => {
			// Recovery needs the instance marker while the profile's Chrome may still exist.
			if (!browser || browserClosed) await rm(paths.ownerPath, { force: true });
		});
		startup.signal.throwIfAborted();
		const writer = createSessionWriter(paths.dir, previous, Date.now, instance);
		owner.defer(() => {
			// A failed launch has no activity clock to finalize its registration.
			// Emergency shutdown of a published session skips all store writes.
			if (!daemon && (!browser || browserClosed)) {
				try {
					writer.release();
				} catch (error) {
					logger.warn(t("daemon.execute.failedPersistSessionState"), {
						error: String(error),
					});
				}
			}
		});
		startupRevision = writer.revision;
		logger.debug(t("daemon.main.sessionStartupPhase"), {
			phase: "launch-chrome",
		});
		browser = await launchChrome({
			instanceArgument: marker,
			profilePath: paths.profilePath,
			headless: !headed,
			executablePath: chromeExecutable(),
			cacheDirectory: join(paths.root, "cache"),
			...browserSettings,
		});
		const { context, page, networkRules } = browser;
		const consumeAuthState =
			record.template || record.profileProbe
				? await restoreTemplateAuthState(paths.profilePath, context)
				: undefined;
		const connection = context.browser();
		if (connection) {
			connection.once("disconnected", onDisconnect);
			if (!connection.isConnected()) onDisconnect();
		}
		startup.signal.throwIfAborted();
		logger.debug(t("daemon.main.sessionStartupPhase"), {
			phase: "restore-tabs",
		});
		daemon = await startServer(
			{
				sessionName: record.name,
				stealth: browser.stealth,
				page,
				context,
				config,
				token: writer.token,
			},
			{ socket, instance, release, idleTimeoutMs: idleTimeout * 1000 },
			async (drained) => {
				try {
					if (!drained) await closeBrowser(false);
				} finally {
					await resources.disposeAsync();
				}
			},
			{
				startupSignal: startup.signal,
				watchDeadline,
				onExit: (exitCode) => process.exit(exitCode),
				usage: writer.usage,
				checkpoint: writer.checkpoint,
				async publish(tabs) {
					logger.debug(t("daemon.main.sessionStartupPhase"), {
						phase: "publish-session",
					});
					// Once publishing begins the daemon owns the outcome.
					process.off("disconnect", onLauncherExit);
					writer.publish(record, tabs);
					startupRevision = writer.revision;
					startup.signal.throwIfAborted();
					writer.usage.touch();

					await consumeAuthState?.();
					watchDeadline(undefined);
				},
				navigation,
				networkRules,
				plugins,
			},
		);
	} catch (error) {
		if (!startup.signal.aborted)
			watchDeadline(performance.now() + startupCleanupTimeoutMs);
		await release().catch((cleanupError: unknown) =>
			logger.error(t("daemon.main.sessionStartupRollbackFailed"), {
				error: String(cleanupError),
			}),
		);
		watchDeadline(undefined);
		recordFinalEvent(id, { event: "startup-failed" });
		signalStartupFailure(error, failureCode, startupRevision);
		throw error;
	}
	if (pendingShutdown) await daemon.shutdown({ reason: pendingShutdown });
	else if (process.connected) {
		logger.info(
			t("daemon.main.sessionStartupPhase"),
			sessionEventData(id, {
				event: "ready",
				boathook: version,
				chrome: browser.context.browser()?.version(),
				patchright: driver.version,
			}),
		);
		signalStartup({ ok: true, phase: "ready" });
	}
}
