import { CommandError } from "@boathook/plugin-sdk";
import type { CDPSession, Page } from "playwright";
import { PageActivity } from "../browser/activity.ts";
import { attachCDPConsoleCapture } from "../browser/cdp-console.ts";
import { pageSource, runWithPageSource } from "../browser/content.ts";
import { BrowserEnvironment } from "../browser/environment.ts";
import { InputHolds, type InputOwner } from "../browser/input-holds.ts";
import { watchActivation } from "../browser/openings.ts";
import { BrowserOperations } from "../browser/operations.ts";
import { verifyDocuments, withRefState } from "../browser/refs.ts";
import { documentRoot, ManagedTabs, type TabState } from "../browser/tabs.ts";
import { commandOperands } from "../commands/call.ts";
import { builtinCommand, selectBuiltinCommand } from "../commands/catalog.ts";
import type {
	PageBehavior,
	PageInvocation,
	RunInventory,
	SessionInvocation,
} from "../commands/definitions/definition.ts";
import {
	answerDialog,
	dialogStatus,
	readDialogInput,
} from "../commands/dialog.ts";
import { handleFrame } from "../commands/frame.ts";
import { handleIntercept } from "../commands/intercept.ts";
import { handleLogin } from "../commands/login.ts";
import { prepareCommandArgs } from "../commands/prepare.ts";
import { createRecordHandler } from "../commands/record/handler.ts";
import { listTabs } from "../commands/tab.ts";
import { createTraceRecorder } from "../commands/trace.ts";
import { createVideoState } from "../commands/video.ts";
import type { FlowCommand } from "../config/schema.ts";
import type { FlowRuntime } from "../flows/runner.ts";
import {
	pluginInfoCommand,
	type Request,
	runtimeConfigCommand,
	type WireRequest,
} from "../ipc/protocol.ts";
import { jsonResponse, type Response } from "../ipc/result.ts";
import { createSessionPlugins } from "../plugins/host.ts";
import { preparePluginInvocation } from "../plugins/invocation.ts";
import { createLogger } from "../runtime/logger.ts";
import {
	browserTimeout,
	CommandTimeout,
	resolveTimeout,
	withTimeout,
} from "../runtime/timeout.ts";
import { completedAction } from "./action-result.ts";
import { type DialogNotice, DialogReplies } from "./dialog-replies.ts";
import type { ServerDeps, ServerOptions } from "./execute.ts";
import { observe } from "./observe.ts";
import { createOutputStore } from "./output.ts";
import { withRoleBrowser } from "./roles.ts";
import type { CommandExecution as Budget, Scheduled } from "./scheduler.ts";

type CommandExecution = Budget & {
	inputOwner?: InputOwner;
	noticeDialog?: DialogNotice;
};
export type RunCommand = (execution: CommandExecution) => Promise<Response>;
type CommandPlan =
	| (Scheduled<RunCommand> & {
			inspection?: true;
			handoff?: { ownership: AbortSignal; reply: () => Promise<Response> };
	  })
	| { response: Response | Promise<Response> };

async function attachPageDiagnostics(
	tab: TabState,
	page: Page,
	client: CDPSession,
): Promise<void> {
	const { consoleBuffer, diagnostics } = tab;
	// Patchright omits Runtime.enable on its own session.
	const runtime = await attachCDPConsoleCapture(client, consoleBuffer).then(
		() => true,
		() => {
			page.on("console", (msg) => {
				consoleBuffer.push({
					level: msg.type(),
					text: msg.text(),
					location: msg.location(),
					timestamp: Date.now(),
				});
			});
			return false;
		},
	);
	if (page.isClosed()) return;
	diagnostics.attach(page, client, runtime);
	// Unsupported targets remain listed by opener, without changing selection.
	await watchActivation(client, tab).catch(() => {});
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
			running = run({ ...execution, executionDeadline, signal });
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
	const { context, config, browserSettings = {} } = deps;
	const replies = new DialogReplies();
	const { plugins, navigation, networkRules } = options ?? {};
	const logger = createLogger();
	const trace = createTraceRecorder({
		retention:
			config?.artifacts?.retention?.traces ??
			config?.artifacts?.retention?.default,
	});
	const videos = createVideoState({
		retention:
			config?.artifacts?.retention?.videos ??
			config?.artifacts?.retention?.default,
	});
	const browser = new BrowserOperations(context, {
		adoptPage: (page): Promise<void> => tabs.adopt(page),
		newScratchPage: (): Promise<Page> => tabs.newScratchPage(),
		closePage: (page, closeOptions): Promise<void> =>
			tabs.closePage(page, closeOptions),
	});
	const settingsError = (error: unknown) =>
		logger.warn("Browser settings cleanup failed", { error: String(error) });
	const environment = new BrowserEnvironment(deps.stealth, {
		context,
		userAgent: browserSettings.userAgent,
		colorScheme: browserSettings.colorScheme,
		error: settingsError,
	});
	const holds = new InputHolds((error) =>
		logger.warn("Input hold cleanup failed", { error: String(error) }),
	);
	const tabs = new ManagedTabs(context, {
		onPage: (page, dialogs) => browser.attach(page, dialogs),
		async prepare(page, tab) {
			const client = await context.newCDPSession(page);
			await environment.attach(page, client, !!tab);
			if (tab) await attachPageDiagnostics(tab, page, client);
			await plugins?.preparePage?.(page, tab?.identity.id);
		},
		async beforeClose(page) {
			await holds.close(page);
			await browser.lifecycle(page, () => videos.finish(browser.expose(page)));
		},
		afterClose(page) {
			holds.closed(page);
			return browser.lifecycle(page, async () => {
				await environment.release(page).catch(settingsError);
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
	const output = createOutputStore();
	const services = {
		clipboard: {} as SessionInvocation["clipboard"],
		config,
		customReporters: plugins?.customReporters,
		videoState: videos,
		trace,
		record: createRecordHandler(),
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

	async function runPage(
		tab: TabState,
		request: Request,
		execution: CommandExecution,
		definition: PageBehavior,
		run: (page: PageInvocation) => Response | Promise<Response>,
	): Promise<Response> {
		holds.assertCompatible(tabs.page(tab), definition.inputUse, request.args);
		const activity =
			request.observe && definition.effect
				? new PageActivity(tab.diagnostics)
				: undefined;
		let linkedTab: TabState | undefined;
		async function openLinkedTab(url: string) {
			checkBudget(execution);
			const newTab = await tabs.newTab();
			try {
				const destination = tabs.page(newTab);
				const finalUrl = await browser.run(
					destination,
					execution.signal,
					async () => {
						const page = browser.expose(destination);
						await page.goto(url, {
							waitUntil: "domcontentloaded",
							timeout: browserTimeout(execution.executionDeadline),
						});
						return page.url();
					},
				);
				checkBudget(execution);
				newTab.openerTabId = tab.identity.id;
				if (request.tab === undefined && tabs.find() === tab)
					tabs.activate(newTab);
				linkedTab = newTab;
				return finalUrl;
			} catch (error) {
				await tabs.close(newTab);
				throw error;
			}
		}
		try {
			const invoke = () =>
				browser.run(
					tabs.page(tab),
					execution.signal,
					(signal) =>
						usePage(
							tab,
							request,
							{ ...execution, signal },
							!!definition.keepsSnapshot,
							(invocation) =>
								runWithPageSource(
									request,
									definition.content,
									tab.identity.id,
									invocation.page,
									invocation.target,
									() => {
										const act = () => run({ ...invocation, openLinkedTab });
										return definition.inputUse
											? invocation.environment.withInputFocus(act)
											: act();
									},
								),
						),
					(pending) => execution.noticeDialog?.(tab.identity.id, pending),
				);
			const { value, opened, followed } =
				definition.effect === "activate"
					? await tabs.trackActivation(
							tab,
							request.tab !== undefined,
							execution.signal,
							execution.executionDeadline,
							invoke,
						)
					: { value: await invoke() };
			if (!value.ok || (!opened && !linkedTab && !activity)) return value;
			const target = linkedTab ?? followed ?? tab;
			const observation =
				activity &&
				(await observe(
					target,
					target === tab ||
						holds.owns(
							tabs.page(target),
							execution.inputOwner ?? request.inputHold,
						)
						? activity.forPage(target.diagnostics)
						: undefined,
					execution,
					(signal, read) =>
						browser.run(tabs.page(target), signal, (current) =>
							usePage(
								target,
								{ ...request, snapshotId: undefined },
								{ ...execution, signal: current },
								true,
								read,
							),
						),
				));
			return completedAction(value, !!request.json, {
				tabId: tab.identity.id,
				openedTabIds: linkedTab
					? [linkedTab.identity.id]
					: opened?.openedTabIds,
				activeTabId: tabs.find()?.identity.id,
				observation,
				observationSource:
					request.contentBoundaries &&
					observation &&
					observation.status === "completed"
						? {
								...pageSource(
									target.identity.id,
									"application/vnd.boathook.observation",
								),
								field: "observation",
							}
						: undefined,
			});
		} finally {
			activity?.dispose();
		}
	}

	async function usePage<T>(
		tab: TabState,
		request: Request,
		execution: CommandExecution,
		keepsSnapshot: boolean,
		run: (page: PageInvocation) => T | Promise<T>,
	): Promise<T> {
		checkBudget(execution);
		const page = tabs.page(tab);
		await tabs.ready(page);
		checkBudget(execution);
		if (!(await verifyDocuments(tab.identity.refs))) tabs.setSnapshotId(tab);
		checkBudget(execution);
		resolveTab({ tab: tab.identity.id, snapshotId: request.snapshotId });
		const exposed = browser.expose(page);
		try {
			return await withRefState(
				tab.identity.refs,
				() =>
					run({
						page: exposed,
						clipboard: services.clipboard,
						activeTabState: tab,
						inputHolds: holds.forPage(
							page,
							exposed,
							tab.identity.id,
							execution.signal,
						),
						environment: environment.forPage(page, execution.signal, exposed),
						target: () => documentRoot(exposed, tab),
						identity: tab.identity,
						withPageLifetime: (run) => browser.withPageLifetime(page, run),
						request,
						config,
						...execution,
					}),
				execution.signal,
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
					browser.run(tabs.page(tab), execution.signal, (signal) =>
						usePage(tab, request, { ...execution, signal }, keepsSnapshot, run),
					),
				),
			withContext: (run) => {
				checkBudget(execution);
				return browser.run(context, execution.signal, (signal) =>
					run({
						sessionContext: browser.expose(context),
						setOffline: (offline) => environment.setOffline(offline, signal),
						signal,
						tabs,
						tabPage: (tab) => browser.expose(tabs.page(tab)),
						resumeTab: async (tab) => {
							const page = tabs.page(tab);
							await tabs.ready(page);
							signal.throwIfAborted();
							await environment.forPage(page, signal).resumeForForeground();
						},
						withScratchPage: (use, scratch) =>
							browser.withScratchPage(use, scratch),
						withTemporaryContext: (use) =>
							browser.withTemporaryContext(
								{ proxy: browserSettings.proxy },
								use,
							),
						withPage: (read) =>
							useSelected((tab) =>
								usePage(
									tab,
									request,
									{ ...execution, signal },
									keepsSnapshot,
									read,
								),
							),
					}),
				);
			},
			flowRuntime: flowRuntime(request, execution),
			runRole: (environment, run) =>
				runRole(request, execution, environment, run),
		};
	}

	function inspect(request: Request, read: RunInventory): CommandPlan {
		return {
			inspection: true,
			run: async (execution) =>
				read({
					request,
					config,
					videoState: {
						directory: videos.directory,
						status: () => videos.status(),
					},
					readOutput: (token, offset) =>
						output.read(token, offset, request.maxOutput),
					listTabs: () =>
						browser.run(context, execution.signal, () =>
							listTabs(
								tabs,
								(tab) => browser.expose(tabs.page(tab)),
								request.json ?? false,
							),
						),
				}),
		};
	}
	function prepare(request: Request): CommandPlan {
		const selected = selectBuiltinCommand(request.cmd, request.args);
		if (selected?.failure) return { response: selected.failure };
		const definition = selected?.definition;
		if (selected?.definition) request = { ...request, args: selected.args };
		const path = [
			request.cmd,
			...(selected?.definition ? selected.prefix : []),
		].join(" ");
		if (request.cmd === pluginInfoCommand && plugins)
			return { response: jsonResponse(plugins.manifests) };
		if (request.cmd === runtimeConfigCommand && plugins)
			return { response: plugins.inspectConfiguration(request.args[0]) };
		if (definition?.scope === "query") {
			const prepared = definition.prepare(path, request.args);
			return {
				response: prepared.ok
					? prepared.run({
							readStatus: options?.readStatus,
							traceStartedAt: trace.startedAt,
						})
					: prepared,
			};
		}
		const pinned = { ...request, tab: tabs.pin(request.tab) };
		if (definition?.scope === "inspect") {
			const prepared = definition.prepare(path, request.args);
			return prepared.ok
				? inspect(pinned, prepared.run)
				: { response: prepared };
		}
		if (definition?.scope === "session") {
			const prepared = definition.prepare(path, request.args);
			if (!prepared.ok) return { response: prepared };
			if (prepared.inspect) return inspect(pinned, prepared.inspect);
			return {
				async run(execution) {
					checkBudget(execution);
					// Any session command can run page steps through its FlowRuntime.
					// Keep their input private to this invocation.
					const inputOwner = Symbol("Session command input");
					try {
						return await prepared.run(
							sessionInvocation(
								pinned,
								{ ...execution, inputOwner },
								!!definition.keepsSnapshot,
							),
						);
					} finally {
						await holds.release(inputOwner);
					}
				},
			};
		}
		if (definition) {
			const prepared = definition.prepare(path, request.args);
			if (!prepared.ok) return { response: prepared };
			if (prepared.inspect) return inspect(pinned, prepared.inspect);
			const read = prepared.inspectPage;
			if (read)
				return {
					inspection: true,
					...onTab(
						pinned,
						(tab) => (execution) =>
							browser.run(tabs.page(tab), execution.signal, (signal) =>
								usePage(
									tab,
									pinned,
									{ ...execution, signal },
									true,
									({ page }) =>
										read({
											listFrames: () =>
												handleFrame(page, ["list"], tab, pinned.json),
											listIntercepts: () =>
												handleIntercept(
													{ page, interceptState: tab.interceptState },
													["list"],
													pinned.json,
												),
										}),
								),
							),
					),
				};
			const dialog = readDialogInput(pinned);
			if (dialog) {
				if (dialog.action === "status" && dialog.actionId !== undefined)
					return {
						response: replies.status(
							dialog.actionId,
							pinned.tab,
							!!pinned.json,
						),
					};
				const tab = resolveTab(pinned);
				if (
					dialog.action !== "status" &&
					!holds.owns(tabs.page(tab), pinned.inputHold)
				)
					throw new CommandError(
						"INPUT_HELD",
						"This tab has input held by another caller.",
						2,
					);
				const pending = tab.dialogs.pending;
				if (dialog.action === "status")
					return {
						response: dialogStatus(
							tab.dialogs,
							{ json: pinned.json, tabId: tab.identity.id },
							replies.actionId(pending),
						),
					};
				if (dialog.dialogId !== undefined && dialog.dialogId !== pending?.id)
					return {
						response: {
							ok: false,
							code: "STALE_DIALOG",
							error: "Dialog is no longer pending on this tab.",
						},
					};
				const reply = () =>
					replies.answer(pending, !!pinned.json, () =>
						answerDialog(pending, dialog),
					);
				if (!pending || pending.owned) return { response: reply() };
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
					runPage(
						tab,
						pinned,
						execution,
						prepared.behavior ?? definition,
						prepared.run,
					);
			return prepared.exclusive
				? { run: (execution) => bind(resolveTab(pinned))(execution) }
				: onTab(pinned, bind);
		}
		const plugin = plugins?.prepare(pinned.cmd, pinned.args);
		if (!plugin)
			return {
				response: { ok: false, error: `Unknown command: ${pinned.cmd}` },
			};
		if (plugin.scope === "inspect")
			return {
				inspection: true,
				run: async (execution) => plugin.run({ request: pinned, ...execution }),
			};
		if (plugin.scope !== "page")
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
				browser.run(tabs.page(tab), execution.signal, (signal) =>
					usePage(tab, pinned, { ...execution, signal }, false, async () => {
						const response = await plugin.run({
							request: pinned,
							...execution,
							signal,
							page: tabs.page(tab),
						});
						return pinned.contentBoundaries
							? {
									...response,
									content: [pageSource(tab.identity.id, "application/json")],
								}
							: response;
					}),
				),
		);
	}

	function markUsed() {
		try {
			options?.usage?.touch();
		} catch (error) {
			logger.warn("Cannot persist last use", { error: String(error) });
		}
	}
	function plan(request: Request, nested = false): CommandPlan {
		const prepared = prepare(request);
		if ("response" in prepared) return prepared;
		const admit =
			(run: RunCommand, tabId?: string): RunCommand =>
			async (execution) => {
				plugins?.requireHealthyConfiguration();
				checkBudget(execution);
				const scoped = async (current: CommandExecution) => {
					if (nested || prepared.inspection) return run(current);
					markUsed();
					try {
						return await run(current);
					} finally {
						markUsed();
					}
				};
				if (tabId) {
					const page = tabs.page(resolveTab({ tab: tabId }));
					return holds.run(
						page,
						execution.inputOwner ?? request.inputHold,
						execution.signal,
						(signal) => scoped({ ...execution, signal }),
					);
				}
				if (request.inputHold)
					throw new CommandError(
						"INVALID_ARGUMENTS",
						"An input hold ID can target only one tab.",
						2,
					);
				const closesTab = request.cmd === "tab" && request.args[0] === "close";
				if (!prepared.inspection && !closesTab) holds.assertIdle();
				return scoped(execution);
			};
		return "select" in prepared
			? {
					handoff: prepared.handoff,
					select: prepared.select,
					bind: (id) => admit(prepared.bind(id), id),
				}
			: { run: admit(prepared.run) };
	}

	function requirePlugin(id: string | undefined) {
		const manifest = id ? plugins?.manifest(id) : undefined;
		if (!manifest)
			throw new CommandError(
				"PLUGIN_NOT_ENABLED",
				id ? `Plugin not enabled: ${id}` : "Expected a plugin ID.",
				2,
			);
		return manifest;
	}

	async function decode({
		command,
		input,
		...target
	}: WireRequest): Promise<Request> {
		if (command === pluginInfoCommand || command === runtimeConfigCommand)
			return {
				...target,
				cmd: command,
				args: typeof input?.id === "string" ? [input.id] : [],
			};
		const [root, id] = command.split(" ");
		const manifest = root === "plugin" ? requirePlugin(id) : undefined;
		const { cmd, args } = commandOperands({ command, input }, manifest);
		const cwd = target.cwd ?? config?.projectDir ?? process.cwd();
		const prepared = manifest
			? preparePluginInvocation(
					manifest,
					[...command.split(" ").slice(2), ...args],
					cwd,
				).args
			: await prepareCommandArgs(cmd, args, cwd);
		return { ...target, cmd, args: prepared };
	}
	async function prepareStep(
		step: FlowCommand,
		outer: Request,
	): Promise<Request> {
		const [root] = step.command.split(" ");
		if (
			!root ||
			(root !== "plugin" &&
				(!builtinCommand(root) ||
					root === "flow" ||
					root === "test-matrix" ||
					root === "output"))
		)
			throw new CommandError(
				"INVALID_FLOW_COMMAND",
				`Flow cannot invoke '${step.command}'.`,
				2,
			);
		return decode({
			...step,
			cwd: outer.cwd,
			tab: step.tab ?? outer.tab,
			snapshotId: step.snapshotId ?? outer.snapshotId,
			json: step.json ?? outer.json,
			observe: step.observe ?? outer.observe,
			contentBoundaries: outer.contentBoundaries,
		});
	}

	function flowRuntime(
		outer: Request,
		execution: CommandExecution,
	): FlowRuntime {
		return {
			signal: execution.signal,
			usePage: async (read) => {
				plugins?.requireHealthyConfiguration();
				checkBudget(execution);
				const tab = resolveTab(outer);
				const page = tabs.page(tab);
				return holds.run(
					page,
					execution.inputOwner,
					execution.signal,
					(allowed) =>
						browser.run(page, allowed, (signal) =>
							usePage(
								tab,
								outer,
								{ ...execution, signal },
								true,
								({ target }) => read(target()),
							),
						),
				);
			},
			execute: (step) =>
				withStepBudget(execution, step.timeout, async (budget) => {
					const request = await prepareStep(step, outer);
					checkBudget(budget);
					const planned = plan(request, true);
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
		return withRoleBrowser(browserSettings, execution.signal, async (role) => {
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
						{ ...execution, inputOwner: Symbol("Role input hold") },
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
		replies,
		shapeOutput(request: Request, response: Response) {
			return request.cmd === "output"
				? response
				: output.limit(response, request.cmd === "text", request.maxOutput);
		},
		plan,
		decode,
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
		async close() {
			tabs.stopRegistration();
			await holds.release();
			return browser.lifecycle(context, () => videos.finish());
		},
		login(name: string, execution: CommandExecution) {
			return browser.run(context, execution.signal, (signal) => {
				const page = browser.expose(deps.page);
				return handleLogin(
					config,
					page,
					["--env", name],
					environment.forPage(deps.page, signal, page).saveImage,
				);
			});
		},
		snapshot: () => tabs.snapshot(),
		clearMemory: (allowRefClear: boolean) =>
			browser.lifecycle(context, () => tabs.clearMemory(allowRefClear)),
		deadline(request: Request) {
			if (builtinCommand(request.cmd)?.timeoutExempt) return undefined;
			return resolveTimeout(request.timeout, config?.timeout);
		},
	};
}
