import type {
	CommandContext,
	SessionCommandContext,
} from "@boathook/plugin-sdk";
import { isCommandError, pluginError } from "@boathook/plugin-sdk";
import type { BrowserContext, Page } from "playwright";
import { clearRefs, markStale, withRefState } from "../browser/refs.ts";
import {
	ManagedTabs,
	type TabRegistry,
	type TabState,
} from "../browser/tabs.ts";
import { attachCDPConsoleCapture } from "../cdp-console.ts";
import { builtinCommand } from "../commands/catalog.ts";
import {
	type SessionCommandServices,
	validateBuiltinInput,
} from "../commands/definitions/definition.ts";
import { attachDialogListener, createDialogState } from "../commands/dialog.ts";
import { createInterceptState } from "../commands/intercept.ts";
import { handleTab } from "../commands/tab.ts";
import { createTraceState } from "../commands/trace.ts";
import { createVideoState } from "../commands/video.ts";
import { handleWipe } from "../commands/wipe.ts";
import { CustomReporterRegistry } from "../flows/custom-reporter.ts";
import { type Request, shutdownCommand } from "../ipc/protocol.ts";
import { pluginResult, type Response } from "../ipc/result.ts";
import { createLogger } from "../logger.ts";
import {
	createEmptyRegistry,
	getPluginSessionState,
	runAfterHooks,
	runBeforeHooks,
} from "../plugins/loader.ts";
import { resolveTimeout } from "../timeout.ts";
import type { ServerDeps, ServerOptions } from "./execute.ts";

function attachPageListeners(
	page: Page,
	tabState: TabState,
	onNavigation?: () => void,
): void {
	page.on("framenavigated", (frame) => {
		if (frame === page.mainFrame()) {
			markStale(tabState.identity?.refs);
			if (tabState.identity) tabState.identity.snapshotId = undefined;
			onNavigation?.();
		}
	});

	// Patchright omits Runtime.enable on its own session. Enable it in a
	// separate CDP session to capture user-triggered console messages.
	attachCDPConsoleCapture(page, tabState.consoleBuffer).catch(() => {
		page.on("console", (msg) => {
			tabState.consoleBuffer.push({
				level: msg.type(),
				text: msg.text(),
				location: msg.location(),
				timestamp: Date.now(),
			});
		});
	});

	page.on("response", (response) => {
		tabState.networkBuffer.push({
			status: response.status(),
			method: response.request().method(),
			url: response.url(),
			timestamp: Date.now(),
		});
	});
}

export function createSessionCommands(
	deps: ServerDeps,
	options: ServerOptions | undefined,
	scheduleSessionStatePersist: () => void,
) {
	const {
		context,
		config,
		stealthOpts,
		proxyConfig,
		flowSources,
		flowLoadErrors,
	} = deps;
	const logger = createLogger();

	// Per-context trace state so each BrowserContext has isolated tracing.
	// WeakMap so closed contexts (e.g. isolated sessions) can be collected.
	const traceStates = new WeakMap<
		BrowserContext,
		ReturnType<typeof createTraceState>
	>();
	function getTraceState(ctx: BrowserContext) {
		let state = traceStates.get(ctx);
		if (!state) {
			state = createTraceState();
			traceStates.set(ctx, state);
		}
		return state;
	}

	const videoState = createVideoState();

	// Cache the in-flight promise (not the resolved page) so concurrent
	// callers share one page instead of racing to create and leak extras.
	const scratchPages = new Map<BrowserContext, Promise<Page>>();
	async function getScratchPage(targetContext: BrowserContext): Promise<Page> {
		const pending = scratchPages.get(targetContext);
		if (pending) {
			try {
				const existing = await pending;
				if (typeof existing.isClosed !== "function" || !existing.isClosed()) {
					return existing;
				}
			} catch {
				// Creation failed — fall through and retry below
			}
		}
		const creating = (async () => {
			const scratchPage = await managedTabs.newScratchPage();
			scratchPage.on("close", () => {
				if (scratchPages.get(targetContext) === creating) {
					scratchPages.delete(targetContext);
				}
			});
			return scratchPage;
		})();
		scratchPages.set(targetContext, creating);
		try {
			return await creating;
		} catch (err) {
			if (scratchPages.get(targetContext) === creating) {
				scratchPages.delete(targetContext);
			}
			throw err;
		}
	}

	// Tab registry for default session
	const tabs: TabRegistry = {
		tabs: [],
		activeTabIndex: 0,
	};
	const dialogState = createDialogState();
	const interceptState = createInterceptState();
	const pluginState = new Map<string, Record<string, unknown>>();

	const pluginRegistry = options?.registry ?? createEmptyRegistry();
	const pluginCommandNames = new Set([
		...pluginRegistry.commands.keys(),
		...(options?.sessionCommands?.keys() ?? []),
	]);
	const customReporters = new CustomReporterRegistry();
	for (const { reporter } of pluginRegistry.reporters.values()) {
		customReporters.register(reporter);
	}

	const managedTabs = new ManagedTabs(context, tabs, {
		attach(tab) {
			attachPageListeners(tab.page, tab, scheduleSessionStatePersist);
			attachDialogListener(tab.page, dialogState);
		},
		prepare: options?.preparePage,
		changed: scheduleSessionStatePersist,
		error: (error) =>
			logger.warn("Managed tab operation failed", { error: String(error) }),
	});

	function buildSessionStateSnapshot() {
		return {
			version: 1,
			activeTabIndex: tabs.activeTabIndex,
			tabs: tabs.tabs.map((tab) => ({
				url: tab.page.url(),
				id: tab.identity?.id,
			})),
		} as const;
	}

	function clearTabReferences(): void {
		for (const tab of tabs.tabs) {
			if (!tab.identity) continue;
			clearRefs(tab.identity.refs);
			tab.identity.snapshotId = undefined;
		}
	}

	const wipeSession = () =>
		handleWipe({ context, tabRegistry: tabs, clearRefs: clearTabReferences });

	const services: SessionCommandServices = {
		sessionContext: context,
		config,
		stealthOpts,
		proxyConfig,
		flowSources,
		flowLoadErrors,
		reloadFlows: deps.reloadFlows,
		readStatus: options?.readStatus,
		tabs,
		managedTabs,
		customReporters,
		dialogState,
		interceptState,
		videoState,
		getTraceState,
		getScratchPage,
		attachPageListeners,
		wipeSession,
		runTabCommand: (request) =>
			handleTab(
				tabs,
				request.args,
				{
					clearRefs: () => {},
					createTab: () => managedTabs.newTab(),
				},
				request.json,
			),
	};

	async function runPluginHandler(id: string, run: () => Promise<Response>) {
		try {
			return pluginResult(await run());
		} catch (error) {
			if (isCommandError(error)) return pluginError(error);
			const message = error instanceof Error ? error.message : String(error);
			return { ok: false as const, error: `Plugin '${id}' error: ${message}` };
		}
	}

	async function run(
		request: Request,
		executionDeadline?: number,
	): Promise<Response> {
		if (request.cmd === shutdownCommand)
			return { ok: true, data: "Daemon stopped." };
		const definition = builtinCommand(request.cmd);
		if (definition) {
			const invalid = validateBuiltinInput(
				request.cmd,
				definition,
				request.args,
			);
			if (invalid) return invalid;
		}
		const sessionCommand = options?.sessionCommands?.get(request.cmd);
		if (sessionCommand) return sessionCommand(request.args, context);
		const invocation = { ...services, request };
		if (definition?.scope === "session") return definition.run(invocation);

		function sessionContextForPlugin(id: string): SessionCommandContext {
			return {
				context,
				config,
				args: request.args,
				executionDeadline,
				request: {
					session: request.session,
					json: request.json,
					timeout: request.timeout,
				},
				...(options?.pluginContext?.(id) ?? {
					options: undefined,
					capabilities: {},
					sessionState: getPluginSessionState(pluginState, id),
				}),
			};
		}
		const pluginCommand = pluginRegistry.commands.get(request.cmd);
		if (
			pluginCommand?.command.scope === "session" &&
			pluginCommand.command.handler
		) {
			const {
				plugin,
				command: { handler },
			} = pluginCommand;
			return runPluginHandler(plugin, () =>
				handler(sessionContextForPlugin(plugin)),
			);
		}
		const withoutPage = definition?.withoutPage?.(invocation);
		if (withoutPage) return withoutPage;
		const activeTabState = request.tab
			? tabs.tabs.find(({ identity }) => identity?.id === request.tab)
			: tabs.tabs[tabs.activeTabIndex];
		if (!activeTabState)
			return {
				ok: false,
				error: "找不到标签页，请用 tab list 查看。",
				code: "TAB_GONE",
				exitCode: 2,
			};
		const { page, identity } = activeTabState;
		if (request.snapshotId && request.snapshotId !== identity?.snapshotId) {
			return {
				ok: false,
				error: "标签页的快照已变化，请重新运行 snapshot。",
				code: "STALE_REF",
				exitCode: 2,
			};
		}
		if (definition?.waitForPage !== false) await managedTabs.ready(page);

		function contextForPlugin(id: string): CommandContext {
			return { ...sessionContextForPlugin(id), page };
		}
		const runPage = async (): Promise<Response> => {
			if (definition)
				return definition.run({
					...invocation,
					page,
					activeTabState,
					identity,
				});
			if (pluginCommand?.command.scope === "page") {
				const {
					plugin,
					command: { handler },
				} = pluginCommand;
				return runPluginHandler(plugin, () =>
					handler(contextForPlugin(plugin)),
				);
			}
			return {
				ok: false,
				error: `Command '${request.cmd}' is not yet implemented.`,
			};
		};
		if (pluginRegistry.hooks.beforeCommand.length) {
			const hookResponse = await runBeforeHooks(
				pluginRegistry,
				request.cmd,
				contextForPlugin,
			);
			if (hookResponse) return pluginResult(hookResponse);
		}
		try {
			const response = await withRefState(identity?.refs, runPage);
			if (pluginRegistry.hooks.afterCommand.length)
				await runAfterHooks(
					pluginRegistry,
					request.cmd,
					contextForPlugin,
					response,
				);
			return response;
		} finally {
			scheduleSessionStatePersist();
			if (identity && !definition?.keepsSnapshot)
				identity.snapshotId = undefined;
		}
	}

	return {
		pluginCommandNames,
		run,
		restore: () => managedTabs.restore(deps.page, options?.navigation),
		snapshot: buildSessionStateSnapshot,
		clearMemory(allowRefClear: boolean) {
			for (const tab of tabs.tabs) {
				tab.consoleBuffer.clear();
				tab.networkBuffer.clear();
			}
			if (allowRefClear) clearTabReferences();
		},
		deadline(request: Request) {
			if (
				request.cmd === shutdownCommand ||
				builtinCommand(request.cmd)?.timeoutExempt ||
				pluginRegistry.commands.get(request.cmd)?.command.timeoutExempt
			)
				return undefined;
			return resolveTimeout(request.timeout, config?.timeout);
		},
	};
}
