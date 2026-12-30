import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import type { CDPSession, Page } from "playwright";
import { PageActivity } from "../browser/activity.ts";
import { attachCDPConsoleCapture } from "../browser/cdp-console.ts";
import { BrowserEnvironment } from "../browser/environment.ts";
import { InputHolds } from "../browser/input-holds.ts";
import { watchActivation } from "../browser/openings.ts";
import { BrowserOperations } from "../browser/operations.ts";
import { verifyDocuments, withRefState } from "../browser/refs.ts";
import { documentRoot, ManagedTabs, type TabState } from "../browser/tabs.ts";
import { commandOperands } from "../commands/call.ts";
import { selectBuiltinCommand } from "../commands/catalog.ts";
import type {
	ExecutionPlan,
	PageAccess,
	PageBehavior,
	PageInvocation,
	SessionInvocation,
} from "../commands/definitions/definition.ts";
import {
	invalidArguments,
	observable,
	readPage,
} from "../commands/definitions/definition.ts";
import { answerDialog, dialogStatus } from "../commands/dialog.ts";
import { runScript } from "../commands/script.ts";
import { listTabs } from "../commands/tab.ts";
import { defaultTarget, targetError } from "../commands/target.ts";
import { createTraceRecorder } from "../commands/trace.ts";
import { createVideoState } from "../commands/video.ts";
import {
	pluginInfoCommand,
	type Request,
	runtimeConfigCommand,
	type WireRequest,
} from "../ipc/protocol.ts";
import { errorResponse, jsonResponse, type Response } from "../ipc/result.ts";
import type { ActionTiming } from "../runtime/action.ts";
import { createLogger } from "../runtime/logger.ts";
import { remainingMs, waitForResult } from "../runtime/timeout.ts";
import { ActionProgress, completedAction } from "./action-result.ts";
import { type DialogNotice, DialogReplies } from "./dialog-replies.ts";
import type { ServerDeps, ServerOptions } from "./execute.ts";
import { observe } from "./observe.ts";
import type { Scheduled } from "./scheduler.ts";
import type { CommandExecution as Budget } from "./supervisor.ts";

type CommandExecution = Budget & {
	noticeDialog?: DialogNotice;
	bindAction?: (
		target: Page | "session",
		effect?: PageBehavior["effect"],
	) => (timing: ActionTiming) => void;
};
export type RunCommand = (execution: CommandExecution) => Promise<Response>;
type CommandPlan =
	| (Scheduled<RunCommand> & {
			action?: ActionProgress;
			guardTab?: string;
	  } & Pick<ExecutionPlan, "inspection" | "allowHeldInput">)
	| { response: Response | Promise<Response> };

function unsupportedStep(): CommandPlan {
	return { response: invalidArguments(t("daemon.commands.stepUnsupported")) };
}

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
	await client.send("Network.enable");
	// Unsupported targets remain listed by opener, without changing selection.
	await watchActivation(client, tab).catch(() => {});
}

function checkBudget({ executionDeadline, signal }: CommandExecution): void {
	signal.throwIfAborted();
	if (!remainingMs(executionDeadline))
		throw new CommandError(
			"COMMAND_NOT_STARTED",
			t("daemon.commands.commandPreparationTimeoutOperationNotExecuted"),
			3,
		);
}

export function createSessionCommands(
	deps: ServerDeps,
	options:
		| (Pick<ServerOptions, "plugins" | "navigation" | "networkRules"> & {
				markUsed?: () => void;
				onStalled?: () => void;
		  })
		| undefined,
	targetsChanged: () => void,
	onSnapshotChanged?: () => void,
) {
	const { context, config } = deps;
	const replies = new DialogReplies();
	const { plugins, navigation, networkRules } = options ?? {};
	const logger = createLogger();
	const trace = createTraceRecorder({
		retention: config?.artifacts?.retention?.traces,
	});
	const browser = new BrowserOperations(context, {
		adoptPage: (page): Promise<void> => tabs.adopt(page),
		newScratchPage: (): Promise<Page> => tabs.newScratchPage(),
		closePage: (page, closeOptions): Promise<void> =>
			tabs.closePage(page, closeOptions),
	});
	const videos = createVideoState({
		retention: config?.artifacts?.retention?.videos,
		lifecycle: (run) => browser.lifecycle(context, run),
	});
	const environment = new BrowserEnvironment(deps.stealth);
	const holds = new InputHolds(
		(error) =>
			logger.warn(t("daemon.commands.inputHoldCleanupFailed"), {
				error: String(error),
			}),
		(run) => browser.withOrderedInput(run),
	);
	const tabs = new ManagedTabs(context, {
		timeout: config?.timeout,
		// APIRequestContext does not run browser extension or plugin routes.
		canFetch: () => !plugins?.manifests.length,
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
		changed() {
			targetsChanged();
			onSnapshotChanged?.();
		},
		error: (error) =>
			logger.warn(t("daemon.commands.managedTabOperationFailed"), {
				error: String(error),
			}),
	});
	const services = {
		clipboard: {} as SessionInvocation["clipboard"],
		config,
		videoState: videos,
		trace,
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

	function beginAction(
		{ bindAction, signal }: CommandExecution,
		action: ActionProgress,
		target: Page | "session",
		effect?: PageBehavior["effect"],
	) {
		const completed = bindAction?.(target, effect);
		action.start();
		return (value: Response) => {
			const timing = action.confirm(value, signal);
			if (timing) completed?.(timing);
			return value;
		};
	}

	async function runPage(
		tab: TabState,
		request: Request,
		execution: CommandExecution,
		definition: PageBehavior,
		run: (page: PageInvocation) => Response | Promise<Response>,
		action: ActionProgress,
		access?: PageAccess,
	): Promise<Response> {
		const page = tabs.page(tab);
		const contextAccess = access === "context";
		holds.assertCompatible(page, definition.inputUse);
		const activity = action.observeRequested
			? new PageActivity(tab.diagnostics)
			: undefined;
		// A write retires its guard before observation. Keep the admitted base ID
		// for this page only, never for a followed popup.
		const baseId = tab.identity.refs.snapshotId;
		action.bind(tab.identity.id, activity);
		// A dialog can transfer the reply while Chrome is handling the input.
		// Keep a live format for both the command and its single observation.
		const output = {
			...request,
			get json() {
				return action.receiver?.json ?? request.json;
			},
		};
		try {
			let recovery: CommandError | undefined;
			const invoke = () =>
				browser.run(
					contextAccess ? context : page,
					execution,
					(signal) =>
						usePage(
							tab,
							output,
							{ ...execution, signal },
							definition.effect === "read",
							async (invocation) => {
								const confirm = beginAction(
									execution,
									action,
									invocation.page,
									definition.effect,
								);
								// Focus recovery and popup adoption can outlive a successful input.
								const act = async () => confirm(await run(invocation));
								const use = definition.inputUse;
								if (!use) return act();
								const modifiers =
									typeof use === "object" && "modifiers" in use
										? use.modifiers
										: undefined;
								const result = await invocation.environment.withInputFocus(
									modifiers?.length ? () => browser.withOrderedInput(act) : act,
									modifiers,
								);
								recovery = result.recovery;
								return result.value;
							},
						),
					contextAccess
						? undefined
						: (pending) =>
								execution.noticeDialog?.(tab.identity.id, pending, action),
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
						actionId: action.receiver?.actionId,
						tabId: tab.identity.id,
						observation: activity && {
							tabId: tab.identity.id,
							status: "skipped",
							network: activity.summary(0),
						},
						openedTabIds: opened?.openedTabIds,
						activeTabId: tabs.find()?.identity.id,
					}),
				};
			}
			const receiver = action.receiver;
			if (!value.ok || (!opened && !activity && !receiver)) return value;
			const json = !!output.json;
			const target = followed ?? tab;
			const observed =
				activity &&
				(target === tab || holds.owns(tabs.page(target), request.inputHold))
					? activity.forPage(target.diagnostics)
					: undefined;
			if (activity) action.observing(target.identity.id, observed);
			const observation =
				activity &&
				(await observe(target, observed, execution, (observation, read) =>
					browser.run(tabs.page(target), observation, (current) =>
						usePage(
							target,
							{ ...request, json, snapshotId: undefined },
							{ ...observation, signal: current },
							true,
							(invocation) =>
								read(invocation, target === tab ? baseId : undefined),
						),
					),
				));
			return completedAction(value, json, {
				actionId: receiver?.actionId,
				tabId: tab.identity.id,
				openedTabIds: opened?.openedTabIds,
				activeTabId: opened || activity ? tabs.find()?.identity.id : undefined,
				observation,
			});
		} finally {
			action.finish();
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
		await waitForResult(execution.signal, tabs.ready(page));
		checkBudget(execution);
		// Session commands (including scripts) can enter here without onTab.
		tab.dialogs.assertUnblocked();
		await verifyDocuments(tab.identity.refs, execution.signal);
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
			targetsChanged();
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
					browser.run(tabs.page(tab), execution, (signal) =>
						usePage(tab, request, { ...execution, signal }, keepsSnapshot, run),
					),
				),
			withContext: (run) => {
				checkBudget(execution);
				return browser.run(context, execution, (signal) =>
					run({
						sessionContext: browser.expose(context),
						setOffline: (offline) => environment.setOffline(offline, signal),
						signal,
						tabs,
						tabPage: (tab) => browser.expose(tabs.page(tab)),
						resumeTab: async (tab) => {
							const page = tabs.page(tab);
							await waitForResult(signal, tabs.ready(page));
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
		if (
			request.step &&
			(definition?.scope === "query" ||
				definition?.scope === "inspect" ||
				request.cmd === pluginInfoCommand ||
				request.cmd === runtimeConfigCommand)
		)
			return unsupportedStep();
		if (request.cmd === pluginInfoCommand && plugins)
			return { response: jsonResponse(plugins.manifests) };
		if (request.cmd === runtimeConfigCommand && plugins)
			return { response: plugins.inspectConfiguration(request.args[0]) };
		const unsupported = (flag: string) => ({
			response: invalidArguments(
				t("daemon.commands.unsupportedOption", { flag, path }),
			),
		});
		const plugin = definition
			? undefined
			: plugins?.prepare(request.cmd, request.args);
		const scope = definition?.scope ?? plugin?.scope;
		// An action can fail while pinning a name or later at admission. Use
		// the actual prepared behavior for both, including mixed read/write verbs.
		const pagePlan =
			definition?.scope === "page"
				? definition.prepare(path, fields)
				: undefined;
		if (pagePlan && !pagePlan.ok) return { response: pagePlan };
		const sessionPlan =
			definition?.scope === "session"
				? definition.prepare(path, fields)
				: undefined;
		if (sessionPlan && !sessionPlan.ok) return { response: sessionPlan };
		const target =
			sessionPlan?.target ??
			(pagePlan && "target" in pagePlan ? pagePlan.target : undefined) ??
			(scope && defaultTarget(scope));
		const error = target && targetError(path, target, request);
		if (error) return { response: invalidArguments(error) };
		const behavior =
			pagePlan && !("dialog" in pagePlan)
				? pagePlan.behavior
				: definition?.behavior;
		const observed = !!request.observe && observable(behavior);
		const action = new ActionProgress(observed);
		const report =
			request.json &&
			(observed ||
				behavior?.effect === "change" ||
				behavior?.effect === "activate")
				? action
				: undefined;
		let pinned: Request;
		try {
			pinned = { ...request, tab: tabs.pin(request.tab) };
		} catch (error) {
			if (!report) throw error;
			return { response: report.receipt(errorResponse(error)) };
		}
		if (definition?.scope === "query" || definition?.scope === "inspect") {
			if (pinned.inputHold) return unsupported("--input-hold");
			// Inventory remains session-wide. Check an explicit tab without
			// borrowing the page or waiting for the renderer.
			if (pinned.tab) resolveTab(pinned);
		}
		if (definition?.scope === "query") {
			const prepared = definition.prepare(path, fields);
			return {
				response: prepared.ok
					? prepared.run({
							listTabs: () => listTabs(tabs, !!request.json),
							json: request.json,
							traceStartedAt: trace.startedAt,
							videoStatus: videos.status,
						})
					: prepared,
			};
		}
		if (definition?.scope === "inspect") {
			const prepared = definition.prepare(path, fields);
			return {
				response: prepared.ok
					? prepared.run({
							request: pinned,
							videoState: { directory: videos.directory },
						})
					: prepared,
			};
		}
		if (sessionPlan && definition) {
			const prepared = sessionPlan;
			if ("read" in prepared)
				return onTab(
					pinned,
					(tab) => (execution) =>
						runPage(tab, pinned, execution, readPage, prepared.read, action),
				);
			const annotate = prepared.annotate ?? definition.annotate;
			if (request.step && !annotate) return unsupportedStep();
			return {
				guardTab: target === "inventory" ? pinned.tab : undefined,
				inspection: prepared.inspection,
				allowHeldInput: prepared.allowHeldInput,
				run: async (execution) => {
					const tab =
						target === "page" || target === "required"
							? resolveTab({ tab: pinned.tab })
							: undefined;
					const invocation = sessionInvocation(
						tab ? { ...pinned, tab: tab.identity.id } : pinned,
						execution,
						!!definition.keepsSnapshot,
					);
					if (!annotate) return prepared.run(invocation);
					const confirm = beginAction(
						execution,
						action,
						tab ? browser.expose(tabs.page(tab)) : "session",
					);
					return confirm(await prepared.run(invocation));
				},
			};
		}
		if (pagePlan) {
			if ("dialog" in pagePlan) {
				if (request.step) return unsupportedStep();
				const { dialog } = pagePlan;
				if (dialog.action === "status" && pinned.inputHold)
					return unsupported("--input-hold");
				if (dialog.action === "status" && dialog.actionId !== undefined) {
					if (pinned.snapshotId) return unsupported("--snapshot-id");
					return {
						response: replies.status(
							dialog.actionId,
							pinned.tab,
							!!pinned.json,
						),
					};
				}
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
				if (!delegated || pinned.inputHold)
					holds.assertAvailable(tabs.page(tab), pinned.inputHold);
				// Reply to this exact dialog. It may outlive the command that opened it.
				return {
					response: replies.answer(pending, !!pinned.json, () =>
						answerDialog(pending, dialog, pinned.json),
					),
				};
			}
			const bind =
				(tab: TabState): RunCommand =>
				(execution) =>
					runPage(
						tab,
						pinned,
						execution,
						pagePlan.behavior,
						pagePlan.run,
						action,
						pagePlan.access,
					);
			const scheduled: Scheduled<RunCommand> = pagePlan.access
				? {
						run: (execution) =>
							bind(resolveTab({ tab: pinned.tab }))(execution),
					}
				: onTab(pinned, bind);
			return {
				...scheduled,
				action: report,
				inspection: pagePlan.inspection,
				allowHeldInput: pagePlan.allowHeldInput,
			};
		}
		if (!plugin)
			return {
				response: {
					ok: false,
					error: t("daemon.commands.unknownCommand", { cmd: pinned.cmd }),
				},
			};
		if (pinned.inputHold) return unsupported("--input-hold");
		if (pinned.observe) return unsupported("--observe");
		if (plugin.scope === "inspect")
			return {
				guardTab: pinned.tab,
				inspection: true,
				allowHeldInput: true,
				run: async (execution) => plugin.run({ request: pinned, ...execution }),
			};
		if (plugin.scope !== "page")
			return {
				run: (execution) => {
					checkBudget(execution);
					const confirm = beginAction(execution, action, "session");
					return browser.run(context, execution, async (signal) =>
						confirm(
							await plugin.run({
								request: pinned,
								...execution,
								signal,
								onStalled: options?.onStalled,
							}),
						),
					);
				},
			};
		return onTab(pinned, (tab) => (execution) => {
			const page = tabs.page(tab);
			return browser.run(page, execution, (signal) =>
				usePage(
					tab,
					pinned,
					{ ...execution, signal },
					true,
					({ page: target }) => {
						const confirm = beginAction(execution, action, target);
						return browser.withPageDispatch(
							() => {
								tab.identity.refs.snapshotId = undefined;
							},
							async () =>
								confirm(
									await plugin.run({
										request: pinned,
										...execution,
										signal,
										page,
									}),
								),
						);
					},
				),
			);
		});
	}

	function plan(request: Request): CommandPlan {
		const prepared = prepare(request);
		if ("response" in prepared) return prepared;
		if (request.step && prepared.inspection) return unsupportedStep();
		if ("run" in prepared && request.inputHold)
			return {
				response: invalidArguments(t("daemon.commands.anInputHoldIdCanTarget")),
			};
		const admit =
			(run: RunCommand, tabId?: string): RunCommand =>
			async (execution) => {
				plugins?.requireHealthyConfiguration();
				checkBudget(execution);
				const scoped = async (current: CommandExecution) => {
					if (prepared.inspection)
						return run({ ...current, bindAction: undefined });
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
						request.inputHold,
						execution.signal,
						(signal) => scoped({ ...execution, signal }),
					);
				}
				if (prepared.guardTab) resolveTab({ tab: prepared.guardTab });
				if (!prepared.allowHeldInput) holds.assertIdle();
				return scoped(execution);
			};
		return "select" in prepared
			? {
					...prepared,
					bind: (id) => admit(prepared.bind(id), id),
				}
			: {
					...prepared,
					check: prepared.allowHeldInput
						? undefined
						: (isBusy) => holds.assertIdle(isBusy),
					run: admit(prepared.run),
				};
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
	return {
		replies,
		bindVideoAction: videos.bindAction,
		plan,
		decode,
		async restore() {
			await plugins?.prepareContext(
				context,
				navigation?.pluginUrl,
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
		snapshot: () => tabs.snapshot(),
		clearMemory: (allowRefClear: boolean) =>
			browser.lifecycle(context, () => tabs.clearMemory(allowRefClear)),
	};
}
