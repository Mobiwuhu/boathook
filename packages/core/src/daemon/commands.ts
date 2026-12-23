import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import type { CDPSession, Page } from "playwright";
import { PageActivity } from "../browser/activity.ts";
import { attachCDPConsoleCapture } from "../browser/cdp-console.ts";
import { BrowserEnvironment } from "../browser/environment.ts";
import { InputHolds, type InputOwner } from "../browser/input-holds.ts";
import { watchActivation } from "../browser/openings.ts";
import { BrowserOperations } from "../browser/operations.ts";
import { verifyDocuments, withRefState } from "../browser/refs.ts";
import { documentRoot, ManagedTabs, type TabState } from "../browser/tabs.ts";
import { evaluateFlowCondition } from "../commands/assert.ts";
import { commandOperands } from "../commands/call.ts";
import { builtinCommand, selectBuiltinCommand } from "../commands/catalog.ts";
import type {
	ExecutionPlan,
	PageBehavior,
	PageInvocation,
	RunInventory,
	SessionInvocation,
} from "../commands/definitions/definition.ts";
import { observable } from "../commands/definitions/definition.ts";
import { answerDialog, dialogStatus } from "../commands/dialog.ts";
import { handleLogin } from "../commands/login.ts";
import { createRecordHandler } from "../commands/record/handler.ts";
import { runScript } from "../commands/script.ts";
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
import { createLogger } from "../runtime/logger.ts";
import { childOperation } from "../runtime/operation.ts";
import { CommandTimeout, resolveTimeout } from "../runtime/timeout.ts";
import { completedAction } from "./action-result.ts";
import { type DialogNotice, DialogReplies } from "./dialog-replies.ts";
import type { ServerDeps, ServerOptions } from "./execute.ts";
import { observe } from "./observe.ts";
import { withRoleBrowser } from "./roles.ts";
import type { Scheduled } from "./scheduler.ts";
import type { CommandExecution as Budget } from "./supervisor.ts";

type CommandExecution = Budget & {
	disconnected?: AbortSignal;
	inputOwner?: InputOwner;
	noticeDialog?: DialogNotice;
};
export type RunCommand = (execution: CommandExecution) => Promise<Response>;
type CommandPlan =
	| (Scheduled<RunCommand> &
			Pick<ExecutionPlan, "inspection" | "allowHeldInput">)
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
			t("daemon.commands.commandPreparationTimeoutOperationNotExecuted"),
			3,
		);
}

async function withStepBudget(
	execution: CommandExecution,
	timeout: number | undefined,
	run: RunCommand,
): Promise<Response> {
	checkBudget(execution);
	const budget =
		timeout &&
		(execution.executionDeadline ?? Infinity) - performance.now() > timeout
			? timeout
			: undefined;
	const work = childOperation(execution.signal, budget, (signal, deadline) =>
		run({
			...execution,
			signal,
			executionDeadline: deadline ?? execution.executionDeadline,
		}),
	);
	try {
		const response = await work.result;
		// Sibling roles have independent children. Only join this step's observations.
		await work.settled;
		return response;
	} catch (error) {
		if (!(error instanceof CommandTimeout)) {
			await work.settled;
			throw error;
		}

		return {
			ok: false,
			code: "COMMAND_OUTCOME_UNKNOWN",
			error: t("daemon.commands.stepExecutionTookMoreThanMilliseconds", {
				ms: error.ms,
			}),
			exitCode: 3,
		};
	}
}

export function createSessionCommands(
	deps: ServerDeps,
	options:
		| (Omit<ServerOptions, "usage"> & { markUsed?: () => void })
		| undefined,
	onTabsChanged: () => void,
) {
	const { context, config, browserSettings = {} } = deps;
	const replies = new DialogReplies();
	const { plugins, navigation, networkRules } = options ?? {};
	const logger = createLogger();
	const trace = createTraceRecorder({
		retention: config?.artifacts?.retention?.traces,
	});
	const videos = createVideoState({
		retention: config?.artifacts?.retention?.videos,
	});
	const browser = new BrowserOperations(context, {
		usePage: (page): (() => void) | undefined => tabs.use(page),
		adoptPage: (page): Promise<void> => tabs.adopt(page),
		newScratchPage: (): Promise<Page> => tabs.newScratchPage(),
		closePage: (page, closeOptions): Promise<void> =>
			tabs.closePage(page, closeOptions),
	});
	const environment = new BrowserEnvironment(deps.stealth);
	const holds = new InputHolds((error) =>
		logger.warn(t("daemon.commands.inputHoldCleanupFailed"), {
			error: String(error),
		}),
	);
	const tabs = new ManagedTabs(context, {
		onPage: (page, dialogs) => browser.attach(page, dialogs),
		async prepare(page, tab) {
			const client = await context.newCDPSession(page);
			await environment.attach(page, client, !!tab);
			if (tab) {
				tabs.trackTitle(tab, client);
				await attachPageDiagnostics(tab, page, client);
			}
			await plugins?.preparePage?.(page, tab?.identity.id);
		},
		async beforeClose(page) {
			await holds.close(page);
			await browser.lifecycle(page, () => videos.finish(browser.expose(page)));
		},
		afterClose(page) {
			holds.closed(page);
			environment.release(page);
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
			logger.warn(t("daemon.commands.managedTabOperationFailed"), {
				error: String(error),
			}),
	});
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
			select: () => {
				const tab = resolveTab({ tab: request.tab });
				tab.dialogs.assertUnblocked();
				return tab.identity.id;
			},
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
		const page = tabs.page(tab);
		holds.assertCompatible(page, definition.inputUse);
		const documentOnly =
			"documentOnly" in definition && definition.documentOnly;
		const activity =
			request.observe && observable(definition)
				? new PageActivity(tab.diagnostics)
				: undefined;
		try {
			let recovery: CommandError | undefined;
			const invoke = () =>
				browser.run(
					page,
					documentOnly && execution.disconnected
						? AbortSignal.any([execution.signal, execution.disconnected])
						: execution.signal,
					(signal) =>
						usePage(
							tab,
							request,
							{ ...execution, signal },
							definition.effect === "read",
							async (invocation) => {
								if (documentOnly)
									return browser.withDocumentCalls(() => run(invocation));
								const use = definition.inputUse;
								if (!use) return run(invocation);
								const result = await invocation.environment.withInputFocus(
									() => run(invocation),
									typeof use === "object" && "modifiers" in use
										? use.modifiers
										: undefined,
								);
								recovery = result.recovery;
								return result.value;
							},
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
			// Input handlers can return a failure after dispatch instead of throwing.
			// Retire the hold in either case. The owner drains it after settlement.
			if (recovery || (definition.inputUse && !value.ok))
				void holds.close(page);
			if (recovery) {
				if (!value.ok)
					return {
						...value,
						error: /* i18n-technical: Machine-readable syntax or value */ `${value.error}\n${recovery.message}`,
					};
				return {
					ok: false,
					code: recovery.code,
					error:
						t("daemon.commands.actionCompletedDoNotRepeatIt") +
						recovery.message,
					report: completedAction(value, true, {
						tabId: tab.identity.id,
						openedTabIds: opened?.openedTabIds,
						activeTabId: tabs.find()?.identity.id,
					}),
				};
			}
			if (!value.ok || (!opened && !activity)) return value;
			const target = followed ?? tab;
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
				openedTabIds: opened?.openedTabIds,
				activeTabId: tabs.find()?.identity.id,
				observation,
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
		// Session commands (including scripts) can enter here without onTab.
		tab.dialogs.assertUnblocked();
		await browser.withDocumentCalls(() => verifyDocuments(tab.identity.refs));
		checkBudget(execution);
		resolveTab({ tab: tab.identity.id, snapshotId: request.snapshotId });
		const exposed = browser.expose(page);
		try {
			return await withRefState(
				tab.identity.refs,
				() =>
					run({
						page: exposed,
						script: (script) =>
							runScript(
								script,
								(send) => browser.scriptChannel(page, send),
								execution.signal,
								tab.identity.id,
								execution.disconnected,
							),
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
			if (!keepsSnapshot) tab.identity.refs.snapshotId = undefined;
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
			allowHeldInput: true,
			run: async () =>
				read({
					request,
					config,
					videoState: {
						directory: videos.directory,
						status: () => videos.status(),
					},
				}),
		};
	}
	function prepare(request: Request): CommandPlan {
		const selected = selectBuiltinCommand(request.cmd, request.args);
		if (selected?.failure) return { response: selected.failure };
		const definition = selected?.definition;
		const fields = request.fields ?? { args: {}, options: {} };

		const path = [
			request.cmd,
			...(selected?.definition ? selected.prefix : []),
		].join(" ");
		if (request.cmd === pluginInfoCommand && plugins)
			return { response: jsonResponse(plugins.manifests) };
		if (request.cmd === runtimeConfigCommand && plugins)
			return { response: plugins.inspectConfiguration(request.args[0]) };
		const pinned = { ...request, tab: tabs.pin(request.tab) };
		if (definition?.scope === "query") {
			const prepared = definition.prepare(path, fields, request);
			return {
				response: prepared.ok
					? prepared.run({
							readStatus: options?.readStatus,
							listTabs: () => listTabs(tabs, !!request.json),
							traceStartedAt: trace.startedAt,
						})
					: prepared,
			};
		}
		if (definition?.scope === "inspect") {
			const prepared = definition.prepare(path, fields, request);
			return prepared.ok
				? inspect(pinned, prepared.run)
				: { response: prepared };
		}
		if (definition?.scope === "session") {
			const prepared = definition.prepare(path, fields, request);
			if (!prepared.ok) return { response: prepared };
			return {
				inspection: prepared.inspection,
				allowHeldInput: prepared.allowHeldInput,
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
			const prepared = definition.prepare(path, fields, request);
			if (!prepared.ok) return { response: prepared };
			if ("dialog" in prepared) {
				const { dialog } = prepared;
				if (dialog.action === "status" && dialog.actionId !== undefined)
					return {
						response: replies.status(
							dialog.actionId,
							pinned.tab,
							!!pinned.json,
						),
					};
				const tab = resolveTab(pinned);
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
							error: t("daemon.commands.dialogNoLongerPendingThisTab"),
						},
					};
				// Only an explicit reply to this handed-off dialog can pass an input
				// owner. It grants no authority to run any other command on the tab.
				const delegated =
					dialog.dialogId !== undefined &&
					pending?.waiting &&
					replies.actionId(pending) !== undefined;
				if (!delegated && !holds.owns(tabs.page(tab), pinned.inputHold))
					throw new CommandError(
						"INPUT_HELD",
						t("daemon.commands.thisTabHasInputHeldBy"),
						2,
					);
				// Reply to this exact dialog. It may outlive the command that opened it.
				return {
					response: replies.answer(pending, !!pinned.json, () =>
						answerDialog(pending, dialog),
					),
				};
			}
			const bind =
				(tab: TabState): RunCommand =>
				(execution) =>
					runPage(tab, pinned, execution, prepared.behavior, prepared.run);
			const scheduled: Scheduled<RunCommand> = prepared.exclusive
				? { run: (execution) => bind(resolveTab(pinned))(execution) }
				: onTab(pinned, bind);
			return {
				...scheduled,
				inspection: prepared.inspection,
				allowHeldInput: prepared.allowHeldInput,
			};
		}
		const plugin = plugins?.prepare(pinned.cmd, pinned.args);
		if (!plugin)
			return {
				response: {
					ok: false,
					error: t("daemon.commands.unknownCommand", { cmd: pinned.cmd }),
				},
			};
		if (plugin.scope === "inspect")
			return {
				inspection: true,
				allowHeldInput: true,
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
		return onTab(pinned, (tab) => (execution) => {
			const page = tabs.page(tab);
			return browser.run(page, execution.signal, (signal) =>
				usePage(tab, pinned, { ...execution, signal }, true, () =>
					browser.withPageDispatch(
						() => {
							tab.identity.refs.snapshotId = undefined;
						},
						() => plugin.run({ request: pinned, ...execution, signal, page }),
					),
				),
			);
		});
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
					options?.markUsed?.();
					try {
						return await run(current);
					} finally {
						options?.markUsed?.();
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
						t("daemon.commands.anInputHoldIdCanTarget"),
						2,
					);
				if (!prepared.allowHeldInput) holds.assertIdle();
				return scoped(execution);
			};
		return "select" in prepared
			? {
					...prepared,
					bind: (id) => admit(prepared.bind(id), id),
				}
			: { ...prepared, run: admit(prepared.run) };
	}

	function requirePlugin(id: string | undefined) {
		const manifest = id ? plugins?.manifest(id) : undefined;
		if (!manifest)
			throw new CommandError(
				"PLUGIN_NOT_ENABLED",
				id
					? t("daemon.commands.pluginNotEnabled", { id })
					: t("daemon.commands.expectedPluginId"),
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
		const cwd = target.cwd ?? config?.projectDir ?? process.cwd();
		return { ...target, ...commandOperands({ command, input }, manifest, cwd) };
	}
	async function prepareStep(
		step: FlowCommand,
		outer: Request,
	): Promise<Request> {
		const [root] = step.command.split(" ");
		const command = root && builtinCommand(root);
		if (root !== "plugin" && (!command || command.entry === "standalone"))
			throw new CommandError(
				"INVALID_FLOW_COMMAND",
				t("daemon.commands.flowCannotInvoke", { command: step.command }),
				2,
			);
		return decode({
			...step,
			cwd: outer.cwd,
			tab: step.tab ?? outer.tab,
			snapshotId: step.snapshotId ?? outer.snapshotId,
			json: step.json ?? outer.json,
			observe: step.observe ?? outer.observe,
		});
	}

	function flowRuntime(
		outer: Request,
		execution: CommandExecution,
	): FlowRuntime {
		return {
			// A disconnected caller cannot start another step, even with
			// --continue-on-error. A deliberate dialog handoff stays connected.
			signal: execution.disconnected
				? AbortSignal.any([execution.signal, execution.disconnected])
				: execution.signal,
			readCondition: async (condition) => {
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
								({ target, executionDeadline }) =>
									evaluateFlowCondition(target(), condition, executionDeadline),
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
				if (!login.ok)
					throw new Error(
						t("daemon.commands.loginFailed", { error: login.error }),
					);
				// Join this role's steps before disposing its plugins and profile.
				const work = childOperation(execution.signal, undefined, (signal) =>
					run(
						isolated.flowRuntime(
							{ ...request, tab: undefined, snapshotId: undefined },
							{ ...execution, signal, inputOwner: Symbol("Role input hold") },
						),
					),
				);
				return await work.result.finally(() => work.settled);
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
					name,
					environment.forPage(deps.page, signal, page).saveImage,
				);
			});
		},
		snapshot: () => tabs.snapshot(),
		clearMemory: (allowRefClear: boolean) =>
			browser.lifecycle(context, () => tabs.clearMemory(allowRefClear)),
		deadline(request: Request) {
			const selected = selectBuiltinCommand(request.cmd, request.args);
			if (
				request.timeout === undefined &&
				selected?.definition &&
				selected.timeoutExempt
			)
				return undefined;
			return resolveTimeout(request.timeout, config?.timeout);
		},
	};
}
