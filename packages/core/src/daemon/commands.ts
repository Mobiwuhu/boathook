import { CommandError } from "@boathook/plugin-sdk";
import type { BrowserContext, Page } from "playwright";
import { attachCDPConsoleCapture } from "../browser/cdp-console.ts";
import { BrowserOperations } from "../browser/operations.ts";
import { withRefState } from "../browser/refs.ts";
import { ManagedTabs, type TabState } from "../browser/tabs.ts";
import { builtinCommand } from "../commands/catalog.ts";
import type {
	PageInvocation,
	SessionInvocation,
} from "../commands/definitions/definition.ts";
import {
	answerDialog,
	dialogStatus,
	readDialogInput,
} from "../commands/dialog.ts";
import { handleLogin } from "../commands/login.ts";
import { prepareCommandArgs } from "../commands/prepare.ts";
import { createRecordHandler } from "../commands/record/handler.ts";
import { createTraceState } from "../commands/trace.ts";
import { createVideoState } from "../commands/video.ts";
import type { FlowCommand } from "../config/schema.ts";
import type { FlowRuntime } from "../flows/runner.ts";
import { pluginInfoCommand, type Request } from "../ipc/protocol.ts";
import { jsonResponse, type Response } from "../ipc/result.ts";
import { createSessionPlugins } from "../plugins/host.ts";
import { preparePluginInvocation } from "../plugins/invocation.ts";
import { createLogger } from "../runtime/logger.ts";
import {
	CommandTimeout,
	resolveTimeout,
	withTimeout,
} from "../runtime/timeout.ts";
import type { ServerDeps, ServerOptions } from "./execute.ts";
import { withRoleBrowser } from "./roles.ts";
import type { CommandExecution, Scheduled } from "./scheduler.ts";

export type RunCommand = (execution: CommandExecution) => Promise<Response>;
type CommandPlan =
	| (Scheduled<RunCommand> & {
			handoff?: { ownership: AbortSignal; reply: () => Promise<Response> };
	  })
	| { response: Response | Promise<Response> };

function attachPageDiagnostics({
	page,
	consoleBuffer,
	networkBuffer,
}: TabState): void {
	// Patchright omits Runtime.enable on its own session.
	attachCDPConsoleCapture(page, consoleBuffer).catch(() => {
		page.on("console", (msg) => {
			consoleBuffer.push({
				level: msg.type(),
				text: msg.text(),
				location: msg.location(),
				timestamp: Date.now(),
			});
		});
	});
	page.on("response", (response) => {
		networkBuffer.push({
			status: response.status(),
			method: response.request().method(),
			url: response.url(),
			timestamp: Date.now(),
		});
	});
}

function checkBudget({ executionDeadline, signal }: CommandExecution): void {
	signal.throwIfAborted();
	if (executionDeadline !== undefined && performance.now() >= executionDeadline)
		throw new CommandError(
			"COMMAND_NOT_STARTED",
			"命令准备超时，操作尚未执行。",
			3,
		);
}

async function withStepBudget(
	execution: CommandExecution,
	timeout: number | undefined,
	run: RunCommand,
): Promise<Response> {
	checkBudget(execution);
	if (
		!timeout ||
		(execution.executionDeadline !== undefined &&
			execution.executionDeadline - performance.now() <= timeout)
	)
		return run(execution);
	const cancellation = new AbortController();
	const signal = AbortSignal.any([execution.signal, cancellation.signal]);
	let running: Promise<Response> | undefined;
	try {
		return await withTimeout((executionDeadline) => {
			running = run({ executionDeadline, signal });
			return running;
		}, timeout);
	} catch (error) {
		if (!(error instanceof CommandTimeout)) throw error;
		cancellation.abort(error);
		await running?.catch(() => {});
		return {
			ok: false,
			code: "COMMAND_OUTCOME_UNKNOWN",
			error: `步骤执行超过 ${timeout} 毫秒。请先检查会话状态再决定是否重试。`,
			exitCode: 3,
		};
	}
}

export function createSessionCommands(
	deps: ServerDeps,
	options: ServerOptions | undefined,
	onTabsChanged: () => void,
) {
	const { sessionName, context, config, proxyConfig } = deps;
	const { plugins, navigation, networkRules } = options ?? {};
	const logger = createLogger();
	const traces = createTraceState();
	const videos = createVideoState({
		retention:
			config?.artifacts?.retention?.videos ??
			config?.artifacts?.retention?.default,
	});
	const browser = new BrowserOperations(context, {
		adoptPage: (page): Promise<void> => tabs.adopt(page),
		closePage: (page, closeOptions): Promise<void> =>
			tabs.closePage(page, closeOptions),
	});
	const tabs = new ManagedTabs(context, {
		attach: attachPageDiagnostics,
		onPage: (page, dialogs) => browser.attach(page, dialogs),
		prepare: plugins?.preparePage,
		async beforeClose(page) {
			await browser
				.lifecycle(page, () => videos.finish(browser.expose(page)))
				.catch((error: unknown) =>
					logger.warn("Failed to save tab recording", { error: String(error) }),
				);
		},
		afterClose(page) {
			return browser.lifecycle(page, async () => {
				try {
					await videos.interrupt(browser.expose(page));
				} finally {
					await plugins?.disposePage(page);
				}
			});
		},
		changed: onTabsChanged,
		error: (error) =>
			logger.warn("Managed tab operation failed", { error: String(error) }),
	});
	let scratch: Page | undefined;

	const services = {
		sessionName,
		config,
		managedTabs: tabs,
		customReporters: plugins?.customReporters,
		videoState: videos,
		traceState: traces,
		record: createRecordHandler(),
		async getScratchPage() {
			if (!scratch || scratch.isClosed()) scratch = await tabs.newScratchPage();
			return browser.expose(scratch);
		},
		async withTemporaryContext<T>(
			run: (context: BrowserContext) => Promise<T>,
		) {
			const chrome = context.browser();
			if (!chrome) throw new Error("The session browser is unavailable.");
			const temporary = await chrome.newContext({ proxy: proxyConfig });
			try {
				return await run(temporary);
			} finally {
				await temporary.close();
			}
		},
	};

	function resolveTab(selector: Pick<Request, "tab" | "snapshotId">): TabState {
		const result = tabs.resolve(selector);
		if (result.ok) return result.tab;
		throw new CommandError(
			result.code ?? "TAB_GONE",
			result.error,
			result.exitCode,
		);
	}

	function onTab(
		request: Request,
		bind: (tab: TabState) => RunCommand,
	): Scheduled<RunCommand> {
		return {
			select: () => resolveTab({ tab: request.tab }).identity.id,
			bind: (id) => bind(resolveTab({ tab: id })),
		};
	}

	async function usePage<T>(
		tab: TabState,
		request: Request,
		execution: CommandExecution,
		keepsSnapshot: boolean,
		run: (page: PageInvocation) => T | Promise<T>,
	): Promise<T> {
		checkBudget(execution);
		await tabs.ready(tab.page);
		checkBudget(execution);
		resolveTab({ tab: tab.identity.id, snapshotId: request.snapshotId });
		try {
			return await withRefState(tab.identity.refs, () =>
				run({
					page: browser.expose(tab.page),
					activeTabState: tab,
					identity: tab.identity,
					withPageLifetime: (run) => browser.lifecycle(tab.page, run),
					request,
					config,
					...execution,
				}),
			);
		} finally {
			onTabsChanged();
			if (!keepsSnapshot) tabs.setSnapshotId(tab);
		}
	}

	function sessionInvocation(
		request: Request,
		execution: CommandExecution,
		keepsSnapshot: boolean,
	): SessionInvocation {
		const useSelected = <T>(run: (tab: TabState) => Promise<T>) => {
			checkBudget(execution);
			return run(resolveTab({ tab: request.tab }));
		};
		return {
			...services,
			...execution,
			request,
			withPage: (run) =>
				useSelected((tab) =>
					browser.run(tab.page, execution.signal, (signal) =>
						usePage(tab, request, { ...execution, signal }, keepsSnapshot, run),
					),
				),
			withContext: (run) => {
				checkBudget(execution);
				return browser.run(context, execution.signal, (signal) =>
					run(browser.expose(context), (read) =>
						useSelected((tab) =>
							usePage(
								tab,
								request,
								{ ...execution, signal },
								keepsSnapshot,
								read,
							),
						),
					),
				);
			},
			flowRuntime: flowRuntime(request, execution),
			runRole: (environment, run) =>
				runRole(request, execution, environment, run),
		};
	}

	function plan(request: Request): CommandPlan {
		const definition = builtinCommand(request.cmd);
		if (request.cmd === pluginInfoCommand && plugins)
			return { response: jsonResponse(plugins.manifests) };
		if (definition?.scope === "query") {
			const prepared = definition.prepare(request.cmd, request.args);
			return {
				response: prepared.ok
					? prepared.run({ readStatus: options?.readStatus })
					: prepared,
			};
		}
		const pinned = { ...request, tab: tabs.pin(request.tab) };
		if (definition?.scope === "session") {
			const prepared = definition.prepare(request.cmd, request.args);
			if (!prepared.ok) return { response: prepared };
			return {
				async run(execution) {
					checkBudget(execution);
					return prepared.run(
						sessionInvocation(pinned, execution, !!definition.keepsSnapshot),
					);
				},
			};
		}
		if (definition) {
			const prepared = definition.prepare(request.cmd, request.args);
			if (!prepared.ok) return { response: prepared };
			const dialog = readDialogInput(pinned);
			if (dialog) {
				const tab = resolveTab(pinned);
				if (dialog === "status") return { response: dialogStatus(tab.dialogs) };
				const pending = tab.dialogs.pending;
				if (!pending || pending.owned)
					return { response: answerDialog(pending, dialog) };
				const reply = () => answerDialog(pending, dialog);
				return {
					...onTab(
						{ ...pinned, tab: tab.identity.id },
						() => async (execution) => {
							checkBudget(execution);
							return reply();
						},
					),
					handoff: { ownership: pending.ownership, reply },
				};
			}
			const bind =
				(tab: TabState): RunCommand =>
				(execution) =>
					browser.run(tab.page, execution.signal, (signal) =>
						usePage(
							tab,
							pinned,
							{ ...execution, signal },
							!!definition.keepsSnapshot,
							prepared.run,
						),
					);
			const { exclusive } = definition;
			return (typeof exclusive === "function" ? exclusive(pinned) : exclusive)
				? { run: (execution) => bind(resolveTab(pinned))(execution) }
				: onTab(pinned, bind);
		}
		const plugin = plugins?.command(pinned.cmd);
		if (!plugin)
			return {
				response: { ok: false, error: `Unknown command: ${pinned.cmd}` },
			};
		if (plugin.scope === "session")
			return {
				run: (execution) => {
					checkBudget(execution);
					return browser.run(context, execution.signal, (signal) =>
						plugin.run({ request: pinned, ...execution, signal }),
					);
				},
			};
		return onTab(
			pinned,
			(tab) => (execution) =>
				browser.run(tab.page, execution.signal, (signal) =>
					usePage(tab, pinned, { ...execution, signal }, false, () =>
						plugin.run({
							request: pinned,
							...execution,
							signal,
							page: tab.page,
						}),
					),
				),
		);
	}

	async function prepareStep(
		step: FlowCommand,
		outer: Request,
	): Promise<Request> {
		const { cmd, args = [] } = step;
		const cwd = outer.cwd ?? config?.projectDir ?? process.cwd();
		const input = {
			cwd,
			tab: step.tab ?? outer.tab,
			snapshotId: step.snapshotId ?? outer.snapshotId,
			json: step.json ?? outer.json,
		};
		if (cmd === "plugin") {
			const [id, ...words] = args;
			const manifest = id && plugins?.manifest(id);
			if (!manifest)
				throw new CommandError(
					"PLUGIN_NOT_ENABLED",
					`此会话未启用插件 ${id ?? ""}。`,
					2,
				);
			const invocation = preparePluginInvocation(manifest, words, cwd);
			return { ...input, cmd: invocation.cmd, args: invocation.args };
		}
		if (!builtinCommand(cmd) || cmd === "flow" || cmd === "test-matrix")
			throw new CommandError(
				"INVALID_FLOW_COMMAND",
				`Flow cannot invoke '${cmd}'.`,
				2,
			);
		return { ...input, cmd, args: await prepareCommandArgs(cmd, args, cwd) };
	}

	function flowRuntime(
		outer: Request,
		execution: CommandExecution,
	): FlowRuntime {
		return {
			signal: execution.signal,
			usePage: async (read) => {
				checkBudget(execution);
				const tab = resolveTab(outer);
				return browser.run(tab.page, execution.signal, (signal) =>
					usePage(tab, outer, { ...execution, signal }, true, ({ page }) =>
						read(page),
					),
				);
			},
			execute: (step) =>
				withStepBudget(execution, step.timeout, async (budget) => {
					const request = await prepareStep(step, outer);
					checkBudget(budget);
					const planned = plan(request);
					if ("response" in planned) return planned.response;
					const run =
						"select" in planned ? planned.bind(planned.select()) : planned.run;
					return run(budget);
				}),
		};
	}

	async function runRole<T>(
		request: Request,
		execution: CommandExecution,
		environment: string,
		run: (runtime: FlowRuntime) => Promise<T>,
	): Promise<T> {
		checkBudget(execution);
		return withRoleBrowser(proxyConfig, execution.signal, async (role) => {
			const rolePlugins =
				plugins &&
				(await createSessionPlugins(plugins.configuration(), async () => {}));
			const isolated = createSessionCommands(
				{ ...deps, ...role },
				{
					plugins: rolePlugins,
					networkRules: role.networkRules,
					pluginUrl: config?.environments?.[environment]?.loginUrl,
				},
				() => {},
			);
			try {
				await isolated.restore();
				checkBudget(execution);
				const login = await isolated.login(environment, execution);
				if (!login.ok) throw new Error(`Login failed: ${login.error}`);
				return await run(
					isolated.flowRuntime(
						{ ...request, tab: undefined, snapshotId: undefined },
						execution,
					),
				);
			} finally {
				try {
					await isolated.close();
				} finally {
					await rolePlugins?.cleanup();
				}
			}
		});
	}

	return {
		plan,
		flowRuntime,
		async restore() {
			await plugins?.prepareContext(
				context,
				options?.pluginUrl ?? navigation?.pluginUrl,
				networkRules,
				browser,
			);
			await tabs.restore(deps.page, navigation);
		},
		close: () =>
			browser.lifecycle(context, async () => {
				try {
					await videos.finish();
				} catch (error) {
					logger.warn("Failed to save session recording", {
						error: String(error),
					});
				} finally {
					await tabs.closeAll();
				}
			}),
		login(environment: string, execution: CommandExecution) {
			return browser.run(context, execution.signal, () =>
				handleLogin(config, browser.expose(deps.page), ["--env", environment]),
			);
		},
		snapshot: () => tabs.snapshot(),
		clearMemory: (allowRefClear: boolean) => tabs.clearMemory(allowRefClear),
		deadline(request: Request) {
			if (builtinCommand(request.cmd)?.timeoutExempt) return undefined;
			return resolveTimeout(request.timeout, config?.timeout);
		},
	};
}
