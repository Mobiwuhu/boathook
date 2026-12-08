import { rm } from "node:fs/promises";
import { join } from "node:path";
import { isCommandError } from "@boathook/plugin-sdk";
import { z } from "incur";
import { closeProfileBrowser } from "../browser/close.ts";
import { launchChrome } from "../browser/launch.ts";
import type { CommandConfig } from "../config/schema.ts";
import { requireLoginCheckFile } from "../config/session.ts";
import { writeRecord } from "../files.ts";
import {
	discoverFlowDirectories,
	type FlowSource,
	loadFlowsFromDirectories,
	mergeFlows,
} from "../flows/loader.ts";
import { cleanupToken, generateToken } from "../ipc/auth.ts";
import { jsonResponse } from "../ipc/result.ts";
import { createLogger } from "../logger.ts";
import { runCleanupHooks } from "../plugins/loader.ts";
import { createSessionPlugins } from "../plugins/registry.ts";
import { chromeExecutable } from "../runtime.ts";
import {
	type NavigationPlan,
	navigationSchema,
} from "../session/navigation.ts";
import { prepareSessionDirectories, sessionPaths } from "../session/paths.ts";
import { checkStalePid, writePidFile } from "../session/process.ts";
import type { StartupResult } from "../session/startup.ts";
import { sessionSchema } from "../session/store.ts";
import { sessionStatus } from "../session/supervisor.ts";
import { startServer } from "./execute.ts";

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
		signalStartup({ ok: true });
	});
}

export async function runSessionDaemon(): Promise<void> {
	const { id, record } = launchSchema.parse(JSON.parse(await Bun.stdin.text()));
	const paths = sessionPaths(record.name);
	prepareSessionDirectories(paths);
	const logger = createLogger();
	const { projectDir, commands, proxy } = record.config;
	const config: CommandConfig = { ...commands, projectDir };
	const flowSources = new Map<string, FlowSource>();
	const flowLoadErrors: string[] = [];
	function reloadFlows() {
		const files = loadFlowsFromDirectories(discoverFlowDirectories(projectDir));
		const { merged, sources } = mergeFlows(
			commands.flows,
			files.flows,
			files.sources,
		);
		config.flows = merged;
		flowSources.clear();
		for (const [name, source] of sources) flowSources.set(name, source);
		flowLoadErrors.splice(0, flowLoadErrors.length, ...files.errors);
		for (const error of files.errors) logger.warn("Flow warning", { error });
	}
	reloadFlows();
	const proxyConfig = proxy?.enabled ? proxy : undefined;
	const loaded = await (async () => {
		await requireLoginCheckFile(record.config.login);
		return createSessionPlugins(record.config, config, (config) =>
			writeRecord(paths.sessionPath, { ...record, config }),
		);
	})().catch((error: unknown) => {
		signalStartupFailure(error, "INVALID_PLUGIN");
		throw error;
	});
	const navigation = await awaitNavigation();
	const lifecycle = { ...paths, idleTimeoutMs: record.idleTimeout * 1000 };
	if (checkStalePid(lifecycle)) throw new Error("此会话的 daemon 已在运行。");
	writePidFile(lifecycle);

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

	const resources = new AsyncDisposableStack();
	resources.defer(() => {
		for (const signal of signals) process.off(signal, onSignal);
	});
	// Removing the PID file lets the supervisor hand off the profile.
	resources.defer(() => rm(paths.pidPath, { force: true }));
	resources.defer(() => rm(paths.socketPath, { force: true }));
	resources.defer(() => cleanupToken(paths.tokenPath));
	resources.defer(() => rm(paths.processPath, { force: true }));
	let browser: Awaited<ReturnType<typeof launchChrome>> | undefined;
	resources.defer(async () => {
		if (browser) await closeProfileBrowser(browser.context, paths.profilePath);
	});
	const release = () => resources.disposeAsync();

	try {
		await rm(paths.socketPath, { force: true });
		startup.signal.throwIfAborted();
		resources.defer(() => runCleanupHooks(loaded.registry));
		await loaded.initialize(navigation.pluginUrl);
		startup.signal.throwIfAborted();
		browser = await launchChrome({
			profilePath: paths.profilePath,
			headless: !record.headed,
			executablePath: chromeExecutable(),
			extensionDirectory: join(paths.run, "network-extension"),
			proxy: proxyConfig,
		});
		const { context, page, networkRules, stealth } = browser;
		const connection = context.browser();
		const onDisconnect = () => {
			logger.error("Chrome 已断开，正在关闭会话。");
			terminate(false, 1, "Chrome 在会话就绪前断开。");
		};
		if (connection) {
			connection.once("disconnected", onDisconnect);
			resources.defer(() => {
				connection.off("disconnected", onDisconnect);
			});
			if (!connection.isConnected()) onDisconnect();
		}
		startup.signal.throwIfAborted();
		daemon = await startServer(
			{
				page,
				context,
				config,
				stealthOpts: stealth,
				token: generateToken(paths.tokenPath),
				proxyConfig,
				flowSources,
				flowLoadErrors,
				reloadFlows,
			},
			lifecycle,
			release,
			{
				startupSignal: startup.signal,
				onExit: (exitCode) => process.exit(exitCode),
				async publish() {
					await writeRecord(paths.sessionPath, record);
					startup.signal.throwIfAborted();
					await writeRecord(paths.processPath, {
						id,
						pid: process.pid,
						socketPath: paths.socketPath,
					});
				},
				statePath: paths.statePath,
				navigation,
				registry: loaded.registry,
				sessionCommands: loaded.sessionCommands,
				readStatus: async () => jsonResponse(await sessionStatus(record.name)),
				pluginContext: loaded.pluginContext,
				prepareContext: (context) =>
					loaded.prepareContext(context, {
						networkRules,
						networkObservation: { open: (page) => context.newCDPSession(page) },
					}),
				preparePage: loaded.preparePage,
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
}
