import { CommandError } from "@boathook/plugin-sdk";
import type { BrowserContext, Page } from "playwright";
import { attachCDPConsoleCapture } from "../browser/cdp-console.ts";
import { withRefState } from "../browser/refs.ts";
import { ManagedTabs, type TabState } from "../browser/tabs.ts";
import { builtinCommand } from "../commands/catalog.ts";
import type { SessionCommandServices } from "../commands/definitions/definition.ts";
import { attachDialogListener, createDialogState } from "../commands/dialog.ts";
import { createInterceptState } from "../commands/intercept.ts";
import { prepareCommandArgs } from "../commands/prepare.ts";
import { createTraceState } from "../commands/trace.ts";
import { createVideoState } from "../commands/video.ts";
import { handleWipe } from "../commands/wipe.ts";
import type { FlowCommand } from "../config/schema.ts";
import type { FlowRuntime } from "../flows/runner.ts";
import type { Request } from "../ipc/protocol.ts";
import type { Response } from "../ipc/result.ts";
import { preparePluginInvocation } from "../plugins/invocation.ts";
import { createLogger } from "../runtime/logger.ts";
import {
	CommandTimeout,
	resolveTimeout,
	withTimeout,
} from "../runtime/timeout.ts";
import type { ServerDeps, ServerOptions } from "./execute.ts";

function attachPageDiagnostics(page: Page, tabState: TabState): void {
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
	const { context, config, stealthOpts, proxyConfig } = deps;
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

	const dialogState = createDialogState();
	const interceptState = createInterceptState();
	const plugins = options?.plugins;

	const managedTabs = new ManagedTabs(context, {
		attach(tab) {
			attachPageDiagnostics(tab.page, tab);
			attachDialogListener(tab.page, dialogState);
		},
		prepare: plugins?.preparePage,
		changed: scheduleSessionStatePersist,
		error: (error) =>
			logger.warn("Managed tab operation failed", { error: String(error) }),
	});

	const services: SessionCommandServices = {
		sessionContext: context,
		config,
		stealthOpts,
		proxyConfig,
		readStatus: options?.readStatus,
		managedTabs,
		customReporters: plugins?.customReporters,
		dialogState,
		interceptState,
		videoState,
		getTraceState,
		getScratchPage,
		wipeSession: () => handleWipe(context, managedTabs),
	};

	async function prepareStep(
		step: FlowCommand,
		outer: Request,
	): Promise<Request> {
		const { cmd, args = [] } = step;
		const cwd = outer.cwd ?? config?.projectDir ?? process.cwd();
		const target = {
			cwd,
			session: outer.session,
			tab: step.tab ?? outer.tab,
			snapshotId: step.snapshotId ?? outer.snapshotId,
			timeout: step.timeout ?? outer.timeout,
			json: step.json ?? outer.json,
		};
		if (cmd === "plugin") {
			const [id, ...words] = args;
			const plugin = id && plugins?.manifest(id);
			if (!plugin)
				throw new CommandError(
					"PLUGIN_NOT_ENABLED",
					`此会话未启用插件 ${id ?? ""}。`,
					2,
				);
			const invocation = preparePluginInvocation(plugin, words, cwd);
			return { ...target, cmd: invocation.cmd, args: invocation.args };
		}
		if (!builtinCommand(cmd) || cmd === "flow" || cmd === "test-matrix")
			throw new CommandError(
				"INVALID_FLOW_COMMAND",
				`Flow cannot invoke '${cmd}'.`,
				2,
			);
		return { ...target, cmd, args: await prepareCommandArgs(cmd, args, cwd) };
	}

	function flowRuntime(
		outer: Request,
		deadline?: number,
		signal?: AbortSignal,
	): FlowRuntime {
		function checkDeadline() {
			signal?.throwIfAborted();
			if (deadline !== undefined && performance.now() >= deadline)
				throw new CommandError(
					"COMMAND_NOT_STARTED",
					"流程已超时，该步骤尚未开始。",
					3,
				);
		}
		return {
			signal,
			page: async () => {
				checkDeadline();
				const target = managedTabs.resolve({ tab: outer.tab });
				if (!target.ok)
					throw new CommandError(
						target.code ?? "TAB_GONE",
						target.error,
						target.exitCode ?? 2,
					);
				const { page } = target.tab;
				await managedTabs.ready(page);
				checkDeadline();
				return page;
			},
			async execute(step) {
				checkDeadline();
				const request = await prepareStep(step, outer);
				checkDeadline();
				if (
					!step.timeout ||
					(deadline !== undefined &&
						deadline - performance.now() <= step.timeout)
				)
					return run(request, deadline, signal);

				const timer = new AbortController();
				const stepSignal = signal
					? AbortSignal.any([signal, timer.signal])
					: timer.signal;
				let running: Promise<Response> | undefined;
				try {
					return await withTimeout((stepDeadline) => {
						running = run(request, stepDeadline, stepSignal);
						return running;
					}, step.timeout);
				} catch (error) {
					if (!(error instanceof CommandTimeout)) throw error;
					timer.abort(error);
					await running?.catch(() => {});
					return {
						ok: false,
						code: "COMMAND_OUTCOME_UNKNOWN",
						error:
							"命令执行超过 " +
							step.timeout +
							" 毫秒。请先检查会话状态再决定是否重试。",
						exitCode: 3,
					};
				}
			},
		};
	}

	async function run(
		request: Request,
		executionDeadline?: number,
		signal?: AbortSignal,
	): Promise<Response> {
		signal?.throwIfAborted();
		const definition = builtinCommand(request.cmd);
		const invocation = {
			...services,
			request,
			executionDeadline,
			signal,
			flowRuntime: flowRuntime(request, executionDeadline, signal),
			async isolatedFlowRuntime(roleContext: BrowserContext, rolePage: Page) {
				const isolated = createSessionCommands(
					{
						page: rolePage,
						context: roleContext,
						config,
						stealthOpts,
						proxyConfig,
					},
					undefined,
					() => {},
				);
				await isolated.restore();
				return isolated.flowRuntime(
					{ ...request, tab: undefined, snapshotId: undefined },
					executionDeadline,
					signal,
				);
			},
		};
		if (definition?.scope === "session") {
			const prepared = definition.prepare(request.cmd, request.args);
			return prepared.ok ? prepared.run(invocation) : prepared;
		}
		const prepared = definition?.prepare(request.cmd, request.args);
		if (prepared && !prepared.ok) return prepared;

		const pluginCommand = plugins?.command(request.cmd);
		if (pluginCommand?.scope === "session")
			return pluginCommand.run(invocation);
		const target = managedTabs.resolve(request);
		if (!target.ok) return target;
		const activeTabState = target.tab;
		const { page, identity } = activeTabState;
		await managedTabs.ready(page);

		const pageInvocation = { ...invocation, page, activeTabState, identity };
		const runPage = async (): Promise<Response> => {
			if (prepared) return prepared.run(pageInvocation);
			if (pluginCommand) return pluginCommand.run(pageInvocation);
			return {
				ok: false,
				error: `Command '${request.cmd}' is not yet implemented.`,
			};
		};
		const hookResponse = await plugins?.beforeCommand(pageInvocation);
		if (hookResponse) return hookResponse;
		try {
			const response = await withRefState(identity?.refs, runPage);
			await plugins?.afterCommand(pageInvocation, response);
			return response;
		} finally {
			scheduleSessionStatePersist();
			if (!definition?.keepsSnapshot) managedTabs.setSnapshotId(activeTabState);
		}
	}

	return {
		flowRuntime,
		run,
		restore: () => managedTabs.restore(deps.page, options?.navigation),
		snapshot: () => managedTabs.snapshot(),
		clearMemory: (allowRefClear: boolean) =>
			managedTabs.clearMemory(allowRefClear),
		deadline(request: Request) {
			if (
				builtinCommand(request.cmd)?.timeoutExempt ||
				plugins?.command(request.cmd)?.timeoutExempt
			)
				return undefined;
			return resolveTimeout(request.timeout, config?.timeout);
		},
	};
}
