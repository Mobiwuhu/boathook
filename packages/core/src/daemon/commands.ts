import { CommandError } from "@boathook/plugin-sdk";
import type { BrowserContext, Page } from "playwright";
import { attachCDPConsoleCapture } from "../browser/cdp-console.ts";
import { withRefState } from "../browser/refs.ts";
import { ManagedTabs, type TabSpace, type TabState } from "../browser/tabs.ts";
import { builtinCommand } from "../commands/catalog.ts";
import type {
	CommandTarget,
	SessionCommandServices,
} from "../commands/definitions/definition.ts";
import { prepareCommandArgs } from "../commands/prepare.ts";
import { createTraceState } from "../commands/trace.ts";
import { createVideoState } from "../commands/video.ts";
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
import { parseProfileName, requireWholeSession } from "../session/name.ts";
import type { ServerDeps, ServerOptions } from "./execute.ts";
import { type CommandLane, controlLane } from "./scheduler.ts";

export type CommandAdmission = {
	space: TabSpace;
	target?: { tab: TabState; page: Page };
	lane?: CommandLane;
};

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
	const { sessionName, context, config, stealthOpts, proxyConfig } = deps;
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

	const plugins = options?.plugins;

	const managedTabs = new ManagedTabs(context, {
		attach: (tab) => attachPageDiagnostics(tab.page, tab),
		prepare: plugins?.preparePage,
		changed: scheduleSessionStatePersist,
		error: (error) =>
			logger.warn("Managed tab operation failed", { error: String(error) }),
	});

	const services: SessionCommandServices = {
		sessionName,
		sessionContext: context,
		config,
		stealthOpts,
		proxyConfig,
		readStatus: options?.readStatus,
		managedTabs,
		customReporters: plugins?.customReporters,
		videoState,
		getTraceState,
		getScratchPage,
	};

	function admit(request: Request, inherited?: TabSpace): CommandAdmission {
		const definition = builtinCommand(request.cmd);
		const command = definition ?? plugins?.command(request.cmd);
		const explicitSpace =
			request.space === undefined ? undefined : parseProfileName(request.space);
		const schedule = command?.schedule;
		const policy =
			typeof schedule === "function" ? schedule(request) : schedule;
		let selection: CommandTarget;
		if (command?.scope === "page" || command?.target === "page") {
			if (inherited) managedTabs.assertSpaceOpen(inherited);
			const space = managedTabs.selectSpace(
				explicitSpace ?? inherited?.name,
				request.tab,
			);
			const resolved = managedTabs.resolve({ tab: request.tab }, space);
			if (!resolved.ok)
				throw new CommandError(
					resolved.code ?? "TAB_GONE",
					resolved.error,
					resolved.exitCode,
				);
			selection = { space, tab: resolved.tab };
		} else if (
			definition?.scope === "session" &&
			definition.target !== "page" &&
			definition.selectTarget
		) {
			selection = definition.selectTarget(
				managedTabs,
				request,
				explicitSpace,
				inherited,
			);
		} else {
			requireWholeSession(explicitSpace);
			selection = { space: managedTabs.selectSpace() };
		}
		const { space, tab } = selection;
		return {
			space,
			target: tab && { tab, page: tab.page },
			lane:
				policy === "control"
					? controlLane
					: command?.scope === "page" && policy !== "session"
						? tab
						: undefined,
		};
	}

	async function prepareStep(
		step: FlowCommand,
		outer: Request,
	): Promise<Request> {
		const { cmd, args = [] } = step;
		const cwd = outer.cwd ?? config?.projectDir ?? process.cwd();
		const target = {
			cwd,
			session: outer.session,
			space: outer.space,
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
		space = managedTabs.selectSpace(outer.space, outer.tab),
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
				managedTabs.assertSpaceOpen(space);
				const target = managedTabs.resolve({ tab: outer.tab }, space);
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
				const admission = admit(request, space);
				if (
					!step.timeout ||
					(deadline !== undefined &&
						deadline - performance.now() <= step.timeout)
				)
					return run(request, admission, deadline, signal);

				const timer = new AbortController();
				const stepSignal = signal
					? AbortSignal.any([signal, timer.signal])
					: timer.signal;
				let running: Promise<Response> | undefined;
				try {
					return await withTimeout((stepDeadline) => {
						running = run(request, admission, stepDeadline, stepSignal);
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
		{ space, target, lane }: CommandAdmission,
		executionDeadline?: number,
		signal?: AbortSignal,
	): Promise<Response> {
		function checkDeadline() {
			signal?.throwIfAborted();
			if (
				executionDeadline !== undefined &&
				performance.now() >= executionDeadline
			)
				throw new CommandError(
					"COMMAND_NOT_STARTED",
					"命令准备超时，操作尚未执行。",
					3,
				);
		}
		function validateTarget(tab: TabState, page: Page) {
			const resolved = managedTabs.resolve(
				request,
				space,
				tab.page === page ? tab : null,
			);
			return resolved.ok ? undefined : resolved;
		}
		checkDeadline();
		if (target) {
			const failure = validateTarget(target.tab, target.page);
			if (failure) return failure;
		} else {
			managedTabs.assertSpaceOpen(space);
		}
		const definition = builtinCommand(request.cmd);
		const invocation = {
			...services,
			request,
			space,
			targetTab: target?.tab,
			executionDeadline,
			signal,
			flowRuntime: flowRuntime(request, space, executionDeadline, signal),
			async isolatedFlowRuntime(roleContext: BrowserContext, rolePage: Page) {
				const isolated = createSessionCommands(
					{
						sessionName,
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
					{
						...request,
						space: undefined,
						tab: undefined,
						snapshotId: undefined,
					},
					undefined,
					executionDeadline,
					signal,
				);
			},
		};
		if (definition?.scope === "session" && definition.target !== "page") {
			const prepared = definition.prepare(request.cmd, request.args);
			return prepared.ok ? prepared.run(invocation) : prepared;
		}
		const prepared = definition?.prepare(request.cmd, request.args);
		if (prepared && !prepared.ok) return prepared;
		const pluginCommand = definition
			? undefined
			: plugins?.command(request.cmd);
		if (pluginCommand?.scope === "session" && pluginCommand.target !== "page")
			return pluginCommand.run(invocation);
		const runPage = prepared?.run ?? pluginCommand?.run;
		if (!runPage)
			return { ok: false, error: `Unknown command: ${request.cmd}` };
		if (!target)
			throw new CommandError("TAB_GONE", "标签页已关闭，请重新选择。");
		const { tab: activeTabState, page } = target;
		const { identity } = activeTabState;
		const pageInvocation = { ...invocation, page, activeTabState, identity };
		if (lane === controlLane) return runPage(pageInvocation);

		await managedTabs.ready(page);
		checkDeadline();
		const readyFailure = validateTarget(activeTabState, page);
		if (readyFailure) return readyFailure;
		const hookResponse = await plugins?.beforeCommand(pageInvocation);
		checkDeadline();
		if (hookResponse) return hookResponse;
		const hookFailure = validateTarget(activeTabState, page);
		if (hookFailure) return hookFailure;
		try {
			const response = await withRefState(identity?.refs, () =>
				runPage(pageInvocation),
			);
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
		admit,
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
