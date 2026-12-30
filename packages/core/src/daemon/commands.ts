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
	PageBehavior,
	PageInvocation,
	SessionInvocation,
} from "../commands/definitions/definition.ts";
import { observable, readPage } from "../commands/definitions/definition.ts";
import { answerDialog, dialogStatus } from "../commands/dialog.ts";
import { runScript } from "../commands/script.ts";
import { listTabs } from "../commands/tab.ts";
import { createTraceRecorder } from "../commands/trace.ts";
import { createVideoState } from "../commands/video.ts";
import {
	pluginInfoCommand,
	type Request,
	runtimeConfigCommand,
	type WireRequest,
} from "../ipc/protocol.ts";
import { errorResponse, jsonResponse, type Response } from "../ipc/result.ts";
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
};
export type RunCommand = (execution: CommandExecution) => Promise<Response>;
type CommandPlan =
	| (Scheduled<RunCommand> & { action?: ActionProgress } & Pick<
				ExecutionPlan,
				"inspection" | "allowHeldInput"
			>)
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
	await client.send("Network.enable");
	// Unsupported targets remain listed by opener, without changing selection.
	await watchActivation(client, tab).catch(() => {});
}

const SAFE_TARGET_COMMANDS = new Set([
	"click",
	"dblclick",
	"hover",
	"focus",
	"check",
	"uncheck",
	"select",
	"fill",
	"type",
	"clear",
	"scroll",
]);
const SAFE_PRESS_KEYS = new Set([
	"Enter",
	"Escape",
	"Tab",
	"Backspace",
	"Delete",
	"Space",
	"ArrowUp",
	"ArrowDown",
	"ArrowLeft",
	"ArrowRight",
]);

function describePageAction(request: Request): string {
	const cmd = request.cmd;
	const args = request.fields?.args ?? {};
	const options = request.fields?.options ?? {};
	if (cmd === "goto") {
		const rawUrl =
			typeof args.url === "string"
				? args.url
				: typeof request.args[0] === "string"
					? request.args[0]
					: undefined;
		if (rawUrl) {
			try {
				const parsed = new URL(rawUrl);
				if (parsed.protocol === "http:" || parsed.protocol === "https:") {
					const path = parsed.pathname || "/";
					return `goto ${path.slice(0, 32)}`;
				}
				return "goto";
			} catch {
				return "goto";
			}
		}
		return "goto";
	}
	if (cmd === "press") {
		const rawKey =
			typeof args.key === "string"
				? args.key
				: typeof request.args[0] === "string"
					? request.args[0]
					: undefined;
		return rawKey && SAFE_PRESS_KEYS.has(rawKey) ? `press ${rawKey}` : "press";
	}
	const named = typeof options.name === "string" ? options.name.trim() : "";
	if (named) {
		const clean = named.replace(/\s+/g, " ").slice(0, 28);
		return `${cmd} ${clean}`;
	}
	if (SAFE_TARGET_COMMANDS.has(cmd)) {
		const rawTarget =
			typeof args.target === "string"
				? args.target
				: typeof args.selector === "string"
					? args.selector
					: typeof request.args[0] === "string"
						? request.args[0]
						: "";
		const cleanTarget = rawTarget.replace(/\s+/g, " ").trim().slice(0, 28);
		if (cleanTarget) return `${cmd} ${cleanTarget}`;
	}
	return cmd;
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

	async function runPage(
		tab: TabState,
		request: Request,
		execution: CommandExecution,
		definition: PageBehavior,
		run: (page: PageInvocation) => Response | Promise<Response>,
		action?: ActionProgress,
	): Promise<Response> {
		const page = tabs.page(tab);
		const actionStartedAt = Date.now();
		holds.assertCompatible(page, definition.inputUse);
		const activity =
			request.observe && observable(definition)
				? new PageActivity(tab.diagnostics)
				: undefined;
		// A write retires its guard before observation. Keep the admitted base ID
		// for this page only, never for a followed popup.
		const baseId = tab.identity.refs.snapshotId;
		action?.bind(tab.identity.id, activity);
		try {
			let recovery: CommandError | undefined;
			const invoke = () =>
				browser.run(
					page,
					execution,
					(signal) =>
						usePage(
							tab,
							request,
							{ ...execution, signal },
							definition.effect === "read",
							async (invocation) => {
								action?.start();
								const use = definition.inputUse;
								if (!use) return run(invocation);
								const modifiers =
									typeof use === "object" && "modifiers" in use
										? use.modifiers
										: undefined;
								const act = () => run(invocation);
								const result = await invocation.environment.withInputFocus(
									modifiers?.length ? () => browser.withOrderedInput(act) : act,
									modifiers,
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
			const mutating =
				definition.effect !== "read" && definition.effect !== "wait";
			const stepLabel = request.step?.trim() || undefined;
			const shouldRecord = value.ok && (Boolean(stepLabel) || mutating);
			const recordNow = () => {
				if (!shouldRecord) return;
				videos.recordAction(
					browser.expose(page),
					stepLabel ? "step" : "cmd",
					stepLabel ?? describePageAction(request),
					actionStartedAt,
				);
			};
			if (!value.ok || (!opened && !activity)) {
				recordNow();
				return value;
			}
			const target = followed ?? tab;
			const observed =
				activity &&
				(target === tab || holds.owns(tabs.page(target), request.inputHold))
					? activity.forPage(target.diagnostics)
					: undefined;
			if (activity) action?.observing(value, target.identity.id, observed);
			const observation =
				activity &&
				(await observe(target, observed, execution, (observation, read) =>
					browser.run(tabs.page(target), observation, (current) =>
						usePage(
							target,
							{ ...request, snapshotId: undefined },
							{ ...observation, signal: current },
							true,
							(invocation) =>
								read(invocation, target === tab ? baseId : undefined),
						),
					),
				));
			recordNow();
			return completedAction(value, !!request.json, {
				tabId: tab.identity.id,
				openedTabIds: opened?.openedTabIds,
				activeTabId: tabs.find()?.identity.id,
				observation,
			});
		} finally {
			action?.finish();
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
					browser.run(tabs.page(tab), execution, async (signal) => {
						const startedAtMs = Date.now();
						const result = await usePage(
							tab,
							request,
							{ ...execution, signal },
							keepsSnapshot,
							run,
						);
						const stepLabel = request.step?.trim() || undefined;
						if (
							request.cmd !== "video" &&
							(Boolean(stepLabel) ||
								(!keepsSnapshot &&
									request.cmd !== "screenshot" &&
									request.cmd !== "trace"))
						) {
							videos.recordAction(
								browser.expose(tabs.page(tab)),
								stepLabel ? "step" : "cmd",
								stepLabel ?? describePageAction(request),
								startedAtMs,
							);
						}
						return result;
					}),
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
		if (request.cmd === pluginInfoCommand && plugins)
			return { response: jsonResponse(plugins.manifests) };
		if (request.cmd === runtimeConfigCommand && plugins)
			return { response: plugins.inspectConfiguration(request.args[0]) };
		// An action can fail while pinning a name or later at admission. Use
		// the actual prepared behavior for both, including mixed read/write verbs.
		const pagePlan =
			definition?.scope === "page"
				? definition.prepare(path, fields, request)
				: undefined;
		if (pagePlan && !pagePlan.ok) return { response: pagePlan };
		const action =
			request.json &&
			pagePlan &&
			!("dialog" in pagePlan) &&
			observable(pagePlan.behavior) &&
			(pagePlan.behavior?.effect !== "wait" || request.observe)
				? new ActionProgress()
				: undefined;
		let pinned: Request;
		try {
			pinned = { ...request, tab: tabs.pin(request.tab) };
		} catch (error) {
			if (!action) throw error;
			return { response: action.receipt(errorResponse(error)) };
		}
		if (definition?.scope === "query") {
			const prepared = definition.prepare(path, fields, request);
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
			const prepared = definition.prepare(path, fields, request);
			return {
				response: prepared.ok
					? prepared.run({
							request: pinned,
							videoState: { directory: videos.directory },
						})
					: prepared,
			};
		}
		if (definition?.scope === "session") {
			const prepared = definition.prepare(path, fields, request);
			if (!prepared.ok) return { response: prepared };
			if ("read" in prepared)
				return onTab(
					pinned,
					(tab) => (execution) =>
						runPage(tab, pinned, execution, readPage, prepared.read),
				);
			return {
				inspection: prepared.inspection,
				allowHeldInput: prepared.allowHeldInput,
				run: async (execution) =>
					prepared.run(
						sessionInvocation(pinned, execution, !!definition.keepsSnapshot),
					),
			};
		}
		if (pagePlan) {
			if ("dialog" in pagePlan) {
				const { dialog } = pagePlan;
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
				if (!delegated) holds.assertAvailable(tabs.page(tab), pinned.inputHold);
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
					);
			const scheduled: Scheduled<RunCommand> = pagePlan.exclusive
				? { run: (execution) => bind(resolveTab(pinned))(execution) }
				: onTab(pinned, bind);
			return {
				...scheduled,
				action,
				inspection: pagePlan.inspection,
				allowHeldInput: pagePlan.allowHeldInput,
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
					return browser.run(context, execution, (signal) =>
						plugin.run({
							request: pinned,
							...execution,
							signal,
							onStalled: options?.onStalled,
						}),
					);
				},
			};
		return onTab(pinned, (tab) => (execution) => {
			const page = tabs.page(tab);
			const startedAtMs = Date.now();
			return browser.run(page, execution, async (signal) => {
				const result = await usePage(
					tab,
					pinned,
					{ ...execution, signal },
					true,
					() =>
						browser.withPageDispatch(
							() => {
								tab.identity.refs.snapshotId = undefined;
							},
							() => plugin.run({ request: pinned, ...execution, signal, page }),
						),
				);
				const stepLabel = pinned.step?.trim() || undefined;
				if (stepLabel && result.ok) {
					videos.recordAction(
						browser.expose(page),
						"step",
						stepLabel,
						startedAtMs,
					);
				}
				return result;
			});
		});
	}

	function plan(request: Request): CommandPlan {
		const prepared = prepare(request);
		if ("response" in prepared) return prepared;
		const admit =
			(run: RunCommand, tabId?: string): RunCommand =>
			async (execution) => {
				plugins?.requireHealthyConfiguration();
				checkBudget(execution);
				const scoped = async (current: CommandExecution) => {
					if (prepared.inspection) return run(current);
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
	return {
		replies,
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
