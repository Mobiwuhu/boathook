import { rm } from "node:fs/promises";
import { join } from "node:path";
import { isCommandError } from "@boathook/plugin-sdk";
import { z } from "incur";
import { closeProfileBrowser } from "../browser/close.ts";
import { launchChrome } from "../browser/launch.ts";
import type { CommandConfig } from "../config/schema.ts";
import { requireLoginCheckFile } from "../config/session.ts";
import { cleanupToken, generateToken } from "../ipc/auth.ts";
import { jsonResponse } from "../ipc/result.ts";
import { createSessionPlugins } from "../plugins/host.ts";
import { chromeExecutable } from "../runtime/executables.ts";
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
	record: sessionSchema,
});

function signalStartup(result: StartupResult): void {
	if (!process.send) throw new Error("缺少会话启动通道。");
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
		const disconnected = () => reject(new Error("会话启动已取消。"));
		process.once("disconnect", disconnected);
		process.once("message", (message) => {
			process.off("disconnect", disconnected);
			const result = navigationSchema.safeParse(message);
			if (result.success) resolve(result.data);
			else reject(new Error("会话导航参数无效。"));
		});
		signalStartup({ ok: true, phase: "prepared" });
	});
}

export async function runSessionDaemon(): Promise<void> {
	const { id, record } = launchSchema.parse(JSON.parse(await Bun.stdin.text()));
	const paths = sessionPaths(record.name);
	prepareSessionDirectories(paths);
	const logger = createLogger();
	const { projectDir, commands, proxy, chrome } = record.config;
	const config: CommandConfig = { ...commands, projectDir };
	const browserSettings = {
		proxy: proxy?.enabled ? proxy : undefined,
		args: chrome?.args,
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
	const onSignal = () => terminate(true, 0, "会话启动已取消。");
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
		logger.error("Chrome 已断开，正在关闭会话。");
		terminate(false, 1, "Chrome 在会话就绪前断开。");
	}
	async function closeBrowser(expectConnected = true) {
		if (!browser || browserClosed) return;
		const connection = browser.context.browser();
		connection?.off("disconnected", onDisconnect);
		const disconnected = connection?.isConnected() === false;
		await closeProfileBrowser(browser.context, paths.profilePath);
		browserClosed = true;
		if (expectConnected && disconnected)
			throw new Error("Chrome 在会话关停时意外断开。");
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
			headless: !record.headed,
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
			{ socket, instance, release, idleTimeoutMs: record.idleTimeout * 1000 },
			async (drained) => {
				try {
					if (!drained) await closeBrowser(false);
				} finally {
					await resources.disposeAsync();
				}
			},
			{
				startupSignal: startup.signal,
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
			logger.error("会话启动回滚失败。", { error: String(cleanupError) }),
		);
		signalStartupFailure(error, "START_FAILED");
		throw error;
	}
	if (pendingShutdown) await daemon.shutdown(pendingShutdown);
	else if (process.connected) signalStartup({ ok: true, phase: "ready" });
}
