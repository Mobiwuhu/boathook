import { rm } from "node:fs/promises";
import { join } from "node:path";
import { t, withLanguage } from "@boathook/i18n";
import { isCommandError } from "@boathook/plugin-sdk";
import { z } from "incur";
import { closeProfileBrowser } from "../browser/close.ts";
import { launchChrome } from "../browser/launch.ts";
import type { CommandConfig } from "../config/schema.ts";
import {
	commandTimeoutMs,
	effectiveSettings,
	launchSettings,
	requireLoginCheckFile,
} from "../config/session.ts";
import { cleanupToken, generateToken } from "../ipc/auth.ts";
import { jsonResponse } from "../ipc/result.ts";
import { createSessionPlugins } from "../plugins/host.ts";
import {
	chromeExecutable,
	compiledExecutable,
} from "../runtime/executables.ts";
import { createLogger } from "../runtime/logger.ts";
import { instanceArgument } from "../runtime/process-identity.ts";
import {
	type NavigationPlan,
	navigationSchema,
} from "../session/navigation.ts";
import { prepareSessionDirectories, sessionPaths } from "../session/paths.ts";
import type { StartupResult } from "../session/startup.ts";
import { sessionSchema } from "../session/store.ts";
import { sessionStatus } from "../session/supervisor.ts";
import { createUsageClock } from "../session/usage.ts";
import { writeRecord } from "../storage/files.ts";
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

function signalStartupFailure(error: unknown, code: string): void {
	if (!process.connected) return;
	const failure = isCommandError(error) ? error : undefined;
	signalStartup({
		ok: false,
		code: failure?.code ?? code,
		exitCode: failure?.exitCode ?? 1,
		error: error instanceof Error ? error.message : String(error),
	});
	process.disconnect?.();
}

function awaitNavigation(): Promise<NavigationPlan> {
	return new Promise((resolve, reject) => {
		const disconnected = () =>
			reject(new Error(t("daemon.main.sessionStartupWasCancelled")));
		process.once("disconnect", disconnected);
		process.once("message", (message) => {
			process.off("disconnect", disconnected);
			const result = navigationSchema.safeParse(message);
			if (result.success) resolve(result.data);
			else
				reject(new Error(t("daemon.main.invalidSessionNavigationParameters")));
		});
		signalStartup({ ok: true, phase: "prepared" });
	});
}

// One small worker per daemon, no extra command processes. All active
// requests share the earliest hard deadline. Zero disarms the watchdog.
function createWatchdog(profile: string, marker: string) {
	const clock = new BigInt64Array(new SharedArrayBuffer(8));
	const worker = new Worker(
		compiledExecutable
			? "/$bunfs/root/watchdog.js"
			: new URL("./watchdog.ts", import.meta.url),
		{ smol: true, ref: false },
	);
	worker.postMessage({ clock, profile, marker });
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

export async function runSessionDaemon(): Promise<void> {
	const launch = launchSchema.parse(JSON.parse(await Bun.stdin.text()));
	await withLanguage(launch.language, () => startDaemon(launch));
}

async function startDaemon({ id, record }: z.infer<typeof launchSchema>) {
	const paths = sessionPaths(record.name);
	prepareSessionDirectories(paths);
	const logger = createLogger();
	const settings = effectiveSettings(record.config);
	const { environments, permissions, artifacts, browser: options } = settings;
	const { headed, idleTimeout } = launchSettings(settings);
	const config: CommandConfig = {
		environments,
		permissions,
		artifacts,
		timeout: commandTimeoutMs(settings),
		projectDir: record.config.projectDir,
	};
	const browserSettings = {
		proxy: options?.proxy?.enabled ? options.proxy : undefined,
		args: options?.args,
	};
	const plugins = await (async () => {
		await requireLoginCheckFile(record.config.login);
		return createSessionPlugins(record.config, (config) =>
			writeRecord(paths.sessionPath, { ...record, config }),
		);
	})().catch((error: unknown) => {
		signalStartupFailure(error, "INVALID_PLUGIN");
		throw error;
	});
	const navigation = await awaitNavigation();
	const socket = await openSessionSocket(paths.socketPath);
	const instance = { id, pid: process.pid, socketPath: paths.socketPath };

	const startup = new AbortController();
	let daemon: Awaited<ReturnType<typeof startServer>> | undefined;
	let pendingShutdown: { saveTabs: boolean; exitCode: number } | undefined;
	function terminate(saveTabs: boolean, exitCode: number, reason: string) {
		if (daemon) {
			void daemon.shutdown({ saveTabs, exitCode });
		} else {
			pendingShutdown ??= { saveTabs, exitCode };
			startup.abort(new Error(reason));
		}
	}
	const onSignal = () =>
		terminate(true, 0, t("daemon.main.sessionStartupWasCancelled"));
	const signals = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
	for (const signal of signals) process.on(signal, onSignal);

	// Keep the instance published until the browser and its usage checkpoint
	// have settled. A new daemon can take over as soon as the socket closes.
	const owner = new AsyncDisposableStack();
	owner.defer(() => {
		for (const signal of signals) process.off(signal, onSignal);
	});
	owner.defer(socket.close);
	owner.defer(() => cleanupToken(paths.tokenPath));
	let browser: Awaited<ReturnType<typeof launchChrome>> | undefined;
	let browserClosed = false;
	owner.defer(async () => {
		// Recovery needs the instance marker while the profile's Chrome may still exist.
		if (!browser || browserClosed) await rm(paths.processPath, { force: true });
	});
	function onDisconnect() {
		logger.error(t("daemon.main.chromeDisconnectedClosingSession"));
		terminate(
			false,
			1,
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
	const resources = owner.use(new AsyncDisposableStack());
	resources.defer(closeBrowser);
	const release = () => owner.disposeAsync();

	try {
		startup.signal.throwIfAborted();
		resources.defer(plugins.cleanup);
		const usage = await createUsageClock(paths.usagePath);
		browser = await launchChrome({
			instanceArgument: instanceArgument(paths.socketPath, id),
			profilePath: paths.profilePath,
			headless: !headed,
			executablePath: chromeExecutable(),
			extensionDirectory: join(paths.run, "network-extension"),
			...browserSettings,
		});
		const { context, page, networkRules } = browser;
		const connection = context.browser();
		if (connection) {
			connection.once("disconnected", onDisconnect);
			if (!connection.isConnected()) onDisconnect();
		}
		startup.signal.throwIfAborted();
		daemon = await startServer(
			{
				sessionName: record.name,
				stealth: browser.stealth,
				page,
				context,
				config,
				token: generateToken(paths.tokenPath),
				browserSettings,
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
				watchDeadline: createWatchdog(
					paths.profilePath,
					instanceArgument(paths.socketPath, id),
				),
				onExit: (exitCode) => process.exit(exitCode),
				usage,
				async publish() {
					await writeRecord(paths.sessionPath, record);
					startup.signal.throwIfAborted();
					usage.touch();
					await writeRecord(paths.processPath, instance);
				},
				statePath: paths.statePath,
				navigation,
				networkRules,
				plugins,
				readStatus: async () =>
					jsonResponse(
						await sessionStatus(record.name, { includeActiveCommand: false }),
					),
			},
		);
	} catch (error) {
		await release().catch((cleanupError: unknown) =>
			logger.error(t("daemon.main.sessionStartupRollbackFailed"), {
				error: String(cleanupError),
			}),
		);
		signalStartupFailure(error, "START_FAILED");
		throw error;
	}
	if (pendingShutdown) await daemon.shutdown(pendingShutdown);
	else if (process.connected) signalStartup({ ok: true, phase: "ready" });
}
