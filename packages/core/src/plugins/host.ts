import { t } from "@boathook/i18n";
import {
	type BoathookPlugin,
	CommandError,
	isCommandError,
	type PluginCommand,
	type PluginConfig,
	type PluginExecution,
	type PluginInstance,
	type PluginPage,
	pluginError,
	pluginResponse,
} from "@boathook/plugin-sdk";
import { z } from "incur";
import type { BrowserContext, Page } from "playwright";
import type { NetworkRuleStore } from "../browser/network-rules.ts";
import type { BrowserOperations } from "../browser/operations.ts";
import {
	enabledPluginSpecs,
	inspectConfig,
	overridePlugin,
	type SessionConfig,
} from "../config/session.ts";
import type { Request } from "../ipc/protocol.ts";
import { jsonResponse, type Response } from "../ipc/result.ts";
import { createLogger } from "../runtime/logger.ts";
import { waitForResult } from "../runtime/timeout.ts";
import { commandWords, type SessionPluginManifest } from "./manifest.ts";
import { loadProductPlugin, validateRuntimeOptions } from "./modules.ts";
import { pluginSignal } from "./signal.ts";

const savedOptions = z.json().optional();

type PluginInvocation = {
	request: Request;
	executionDeadline?: number;
	signal?: AbortSignal;
	onStalled?: () => void;
};

type ConfigurationUpdate = {
	plugin: string;
	stage: "apply" | "persist" | "rollback";
	startedAt: number;
	stalled: boolean;
};
type SessionPluginCommand =
	| {
			scope: "session" | "inspect";
			run: (invocation: PluginInvocation) => Promise<Response>;
	  }
	| {
			scope: "page";
			run: (invocation: PluginInvocation & { page: Page }) => Promise<Response>;
	  };
type LoadedPlugin = {
	plugin: BoathookPlugin;
	instance: PluginInstance;
	options: unknown;
};
type Cleanup = () => void | Promise<void>;
type ConfigEdit = Parameters<PluginConfig["change"]>[0];

export type SessionPluginHost = Awaited<
	ReturnType<typeof createSessionPlugins>
>;

// Only host-owned identifiers may cross the shutdown IPC boundary. Plugin
// exceptions can contain arbitrary page data and stay in the daemon log.
export class PluginDisposalError extends Error {
	constructor(
		readonly plugin: string,
		readonly scope: "page" | "context",
		readonly tab: string | undefined,
		cause: unknown,
	) {
		super(t("plugins.host.failedReleaseResourcesPlugin", { plugin }), {
			cause,
		});
	}
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function commandExecution(
	id: string,
	{ executionDeadline, signal }: PluginInvocation,
): PluginExecution {
	return Object.freeze({
		signal: pluginSignal(signal, () =>
			createLogger().warn(t("plugins.host.cancellationListenerFailed"), {
				plugin: id,
			}),
		),
		remainingMs: () =>
			executionDeadline === undefined
				? undefined
				: Math.max(0, executionDeadline - performance.now()),
	});
}

function assertCanCommit(execution: PluginExecution): void {
	execution.signal.throwIfAborted();
	if (execution.remainingMs() === 0)
		throw new CommandError(
			"COMMAND_NOT_STARTED",
			t("plugins.host.pluginConfigurationUpdateTimeoutNotSubmitted"),
			3,
		);
}

async function runPluginCommand(
	id: string,
	invocation: PluginInvocation,
	run: (execution: PluginExecution) => unknown,
	commit?: (result: unknown, execution: PluginExecution) => Promise<Response>,
): Promise<Response> {
	try {
		invocation.signal?.throwIfAborted();
		const execution = commandExecution(id, invocation);
		// Only abandon plugin code. Once the host begins a configuration
		// transaction, it must finish committing or rolling back before reuse.
		const result = await waitForResult(invocation.signal, run(execution));
		return commit ? await commit(result, execution) : pluginResponse(result);
	} catch (error) {
		if (isCommandError(error)) return pluginError(error);
		return {
			ok: false,
			error: t("plugins.host.pluginExecutionFailed", {
				id,
				value: errorMessage(error),
			}),
		};
	}
}

function bindPage(page: Page): PluginPage {
	return Object.freeze<PluginPage>({
		url: () => page.url(),
		title: () => page.title(),
		evaluate<Result, Arg>(
			fn: Parameters<typeof page.evaluate<Result, Arg>>[0],
			arg: Arg,
			isolatedContext = true,
		) {
			return page.evaluate<Result, Arg>(fn, arg, { isolatedContext });
		},
		async evaluateHandle<Result, Arg>(
			fn: Parameters<typeof page.evaluateHandle<Result, Arg>>[0],
			arg: Arg,
			isolatedContext = true,
		) {
			const handle = await page.evaluateHandle<Result, Arg>(fn, arg, {
				isolatedContext,
			});
			return Object.freeze({
				dispose: () => handle.dispose(),
				asElement() {
					const element = handle.asElement();
					return (
						element &&
						Object.freeze({
							boundingBox: () => element.boundingBox(),
							dispose: () => element.dispose(),
						})
					);
				},
			});
		},
		screenshot: (options) => page.screenshot({ ...options, mask: undefined }),
		mouse: Object.freeze<PluginPage["mouse"]>({
			click: (...args) => page.mouse.click(...args),
			dblclick: (...args) => page.mouse.dblclick(...args),
			down: (...args) => page.mouse.down(...args),
			move: (...args) => page.mouse.move(...args),
			up: (...args) => page.mouse.up(...args),
			wheel: (...args) => page.mouse.wheel(...args),
		}),
		keyboard: Object.freeze<PluginPage["keyboard"]>({
			down: (...args) => page.keyboard.down(...args),
			insertText: (...args) => page.keyboard.insertText(...args),
			press: (...args) => page.keyboard.press(...args),
			type: (...args) => page.keyboard.type(...args),
			up: (...args) => page.keyboard.up(...args),
		}),
	});
}

export async function createSessionPlugins(
	initialConfig: SessionConfig,
	persistConfig: (config: SessionConfig) => Promise<void>,
) {
	let applied = initialConfig;
	let rollbackFailed: string | undefined;
	let transaction: ConfigurationUpdate | undefined;
	let updating: Promise<void> | undefined;
	let closing = false;
	let operations: BrowserOperations | undefined;
	let preparedContext: BrowserContext | undefined;
	const logger = createLogger();
	const plugins = new Map<string, LoadedPlugin>();
	const commands = new Map<string, (argv: string[]) => SessionPluginCommand>();
	const pageFacades = new WeakMap<Page, PluginPage>();
	const pages = new Map<
		Page,
		{ ready: Promise<void>; dispose: () => Promise<void> }
	>();
	const pageWork = new Set<Promise<void>>();
	const contextResources = new AsyncDisposableStack();
	const info: SessionPluginManifest[] = [];

	function browser(): BrowserOperations {
		if (!operations)
			throw new Error(t("plugins.host.pluginBrowserContextNotPrepared"));
		return operations;
	}
	function browserContext(): BrowserContext {
		if (!preparedContext)
			throw new Error(t("plugins.host.pluginBrowserContextNotPrepared"));
		return preparedContext;
	}

	function requireHealthyConfiguration(): void {
		if (transaction?.stalled)
			throw new CommandError(
				"CONFIG_UPDATE_PENDING",
				t("plugins.host.configurationPending", {
					plugin: transaction.plugin,
					stage: transaction.stage,
				}),
				3,
			);
		if (rollbackFailed)
			throw new CommandError(
				"RESTART_REQUIRED",
				t("plugins.host.pluginConfigurationRecoveryNotCompletedPlease", {
					rollbackFailed,
				}),
			);
	}

	function pageFacade(rawPage: Page): PluginPage {
		let page = pageFacades.get(rawPage);
		if (!page) {
			page = bindPage(browser().expose(rawPage));
			pageFacades.set(rawPage, page);
		}
		return page;
	}

	function pageOperation(run: () => Promise<void>): Promise<void> {
		if (updating) return updating.then(() => pageOperation(run));
		const operation = Promise.resolve().then(run);
		pageWork.add(operation);
		return operation.finally(() => pageWork.delete(operation));
	}

	function registerDisposal(
		resources: AsyncDisposableStack,
		plugin: string,
		tab?: string,
	) {
		return (dispose: Cleanup) => {
			resources.defer(async () => {
				try {
					await dispose();
				} catch (error) {
					logger.warn(t("plugins.host.pluginResourceReleaseFailed"), {
						plugin,
						stage: "dispose",
						tab,
						error: errorMessage(error),
					});
					throw new PluginDisposalError(
						plugin,
						resources === contextResources ? "context" : "page",
						tab,
						error,
					);
				}
			});
		};
	}

	async function prepare(
		plugin: string,
		stage: "prepareContext" | "preparePage",
		run: () => void | Promise<void>,
		tab?: string,
	) {
		const startedAt = performance.now();
		try {
			await run();
		} catch (error) {
			const target = tab ? t("plugins.host.tab", { tab }) : "";
			throw new CommandError(
				isCommandError(error) ? error.code : "PLUGIN_PREPARE_FAILED",
				t("plugins.host.pluginSFailed", {
					plugin,
					stage,
					target,
					value: errorMessage(error),
				}),
				isCommandError(error) ? error.exitCode : 1,
			);
		} finally {
			logger.debug(t("plugins.host.pluginPreparationPhaseEnded"), {
				plugin,
				stage,
				tab,
				durationMs: Math.round(performance.now() - startedAt),
			});
		}
	}

	function preparePage(rawPage: Page, tab?: string): Promise<void> {
		const registered = pages.get(rawPage);
		if (registered) return registered.ready;
		function assertOpen(): void {
			if (closing || rawPage.isClosed())
				throw new CommandError(
					"TAB_GONE",
					t("plugins.host.tabClosedPleaseSelectAgain"),
				);
		}
		assertOpen();
		const resources = new AsyncDisposableStack();
		const ready = pageOperation(async () => {
			try {
				assertOpen();
				const page = pageFacade(rawPage);
				for (const [id, { instance }] of plugins) {
					const hook = instance.preparePage;
					if (!hook) continue;
					await prepare(
						id,
						"preparePage",
						() =>
							browser().lifecycle(rawPage, () =>
								hook({
									page,
									rawPage: browser().expose(rawPage),
									onDispose: registerDisposal(resources, id, tab),
								}),
							),
						tab,
					);
					assertOpen();
				}
			} catch (error) {
				const closed = rawPage.isClosed();
				await browser()
					.lifecycle(rawPage, () => resources.disposeAsync())
					.catch(() => {});
				if (closed && (!isCommandError(error) || error.code !== "TAB_GONE"))
					throw new CommandError("TAB_GONE", errorMessage(error));
				throw error;
			}
		});
		let disposing: Promise<void> | undefined;
		function dispose(): Promise<void> {
			disposing ??= pageOperation(async () => {
				await ready.catch(() => {});
				await browser().lifecycle(rawPage, () => resources.disposeAsync());
			}).finally(() => pages.delete(rawPage));
			return disposing;
		}
		pages.set(rawPage, { ready, dispose });
		return ready;
	}

	async function saveOptions(
		loaded: LoadedPlugin,
		edit: ConfigEdit,
		execution: PluginExecution,
		{ signal, onStalled }: PluginInvocation,
	): Promise<Response> {
		const { plugin, instance, options: previous } = loaded;
		requireHealthyConfiguration();
		assertCanCommit(execution);
		const spec = applied.plugins.find(({ id }) => id === plugin.name);
		if (!spec)
			throw new CommandError(
				"PLUGIN_NOT_ENABLED",
				t("config.session.thisSessionDoesNotHavePlugin", { id: plugin.name }),
			);
		const result = edit(structuredClone(spec.options));
		const candidate = savedOptions.safeParse(result.options);
		if (!candidate.success)
			throw new CommandError(
				"INVALID_PLUGIN_OPTIONS",
				t("plugins.host.pluginNeedsReturnConfigurationSaveableAs", {
					name: plugin.name,
				}),
			);
		const response = pluginResponse(result.data);
		const nextOptions = validateRuntimeOptions(plugin, candidate.data);
		const next = overridePlugin(applied, { ...spec, options: candidate.data });
		const gate = Promise.withResolvers<void>();
		updating = gate.promise;
		const rollback = new AsyncDisposableStack();
		// A provider can still commit after its caller leaves. Keep ownership and
		// reject other work until the actual write or rollback has settled.
		const stalled = () => {
			if (!transaction) return;
			transaction.stalled = true;
			onStalled?.();
		};
		try {
			// Preparing pages own their ongoing work. No options have been
			// applied yet, so a cancelled writer can release the gate immediately.
			await waitForResult(signal, Promise.allSettled(pageWork));
			assertCanCommit(execution);
			transaction = {
				plugin: plugin.name,
				stage: "apply",
				startedAt: performance.now(),
				stalled: false,
			};
			signal?.addEventListener("abort", stalled, { once: true });
			await browser().lifecycle(browserContext(), () =>
				instance.applyOptions?.({
					previous: structuredClone(previous),
					next: structuredClone(nextOptions),
					execution,
					onRollback: (undo) => rollback.defer(undo),
				}),
			);
			assertCanCommit(execution);
			transaction.stage = "persist";
			await persistConfig(next);
			applied = next;
			loaded.options = nextOptions;
			return response;
		} catch (error) {
			if (!transaction) throw error;
			transaction.stage = "rollback";
			try {
				await browser().lifecycle(browserContext(), () =>
					rollback.disposeAsync(),
				);
			} catch (rollbackError) {
				rollbackFailed = plugin.name;
				logger.error(t("plugins.host.pluginConfigurationRollbackFailed"), {
					plugin: plugin.name,
					error: errorMessage(rollbackError),
				});
				throw new CommandError(
					"CONFIG_ROLLBACK_FAILED",
					t("plugins.host.pluginConfigurationRecoveryNotCompletedPlease2", {
						name: plugin.name,
					}),
					1,
				);
			}
			throw error;
		} finally {
			signal?.removeEventListener("abort", stalled);
			transaction = undefined;
			updating = undefined;
			gate.resolve();
		}
	}

	function registerCommand(loaded: LoadedPlugin, command: PluginCommand) {
		const { plugin } = loaded;
		const name = [plugin.name, ...commandWords(command)].join(":");
		commands.set(name, (argv) => {
			if (command.scope === "page") {
				const run = command.prepare(argv);
				return {
					scope: "page",
					run: (invocation) =>
						runPluginCommand(plugin.name, invocation, (execution) =>
							run({ page: pageFacade(invocation.page), execution }),
						),
				};
			}
			if (command.scope === "inspect") {
				const run = command.prepare(argv);
				return {
					scope: "inspect",
					run: (invocation) =>
						runPluginCommand(plugin.name, invocation, (execution) =>
							run({
								execution,
								config: Object.freeze({
									current: structuredClone(loaded.options),
								}),
							}),
						),
				};
			}
			const run = command.prepare(argv);
			return {
				scope: "session",
				run: (invocation) => {
					const edits = new Map<symbol, ConfigEdit>();
					return runPluginCommand(
						plugin.name,
						invocation,
						(execution) =>
							run({
								execution,
								config: Object.freeze<PluginConfig>({
									current: structuredClone(loaded.options),
									change(edit) {
										const change = Symbol();
										edits.set(change, edit);
										return change;
									},
								}),
							}),
						async (result, execution) => {
							const edit =
								typeof result === "symbol" ? edits.get(result) : undefined;
							return edit
								? saveOptions(loaded, edit, execution, invocation)
								: pluginResponse(result);
						},
					);
				},
			};
		});
	}

	for (const spec of enabledPluginSpecs(initialConfig)) {
		const { plugin, instance, manifest } = await loadProductPlugin(
			spec.entry,
			spec.id,
		);
		if (plugins.has(spec.id))
			throw new CommandError(
				"INVALID_PLUGIN",
				t("plugins.host.pluginDuplicate", { id: spec.id }),
			);
		const loaded = {
			plugin,
			instance,
			options: validateRuntimeOptions(plugin, spec.options),
		};
		plugins.set(spec.id, loaded);
		info.push({ ...manifest, entry: spec.entry, source: spec.source });
		for (const command of instance.commands ?? [])
			registerCommand(loaded, command);
	}
	return {
		prepare: (name: string, argv: string[]) => commands.get(name)?.(argv),
		inspectConfiguration(id?: string): Response {
			try {
				return jsonResponse(inspectConfig(applied, id, rollbackFailed));
			} catch (error) {
				return pluginError(error);
			}
		},
		get restartRequired() {
			return rollbackFailed !== undefined;
		},
		get configurationUpdate() {
			if (!transaction) return undefined;
			const { startedAt, ...state } = transaction;
			return { ...state, elapsedMs: Math.floor(performance.now() - startedAt) };
		},
		requireHealthyConfiguration,
		manifests: Object.freeze(info),
		manifest: (id: string) => info.find((entry) => entry.id === id),
		async prepareContext(
			context: BrowserContext,
			url: string | undefined,
			networkRules: Pick<NetworkRuleStore, "forPlugin"> | undefined,
			browserOperations: BrowserOperations,
		) {
			operations = browserOperations;
			preparedContext = context;
			for (const [id, { instance, options }] of plugins) {
				const hook = instance.prepareContext;
				if (!hook) continue;
				await prepare(id, "prepareContext", () =>
					browserOperations.lifecycle(context, () =>
						hook({
							context: browserOperations.expose(context),
							url,
							options: structuredClone(options),
							capabilities: { networkRules: networkRules?.forPlugin(id) },
							onDispose: registerDisposal(contextResources, id),
						}),
					),
				);
			}
		},
		preparePage: [...plugins.values()].some(
			({ instance }) => instance.preparePage,
		)
			? preparePage
			: undefined,
		async disposePage(page: Page) {
			await pages.get(page)?.dispose();
		},
		async cleanup() {
			closing = true;
			await updating;
			const resources = new AsyncDisposableStack();
			const context = preparedContext;
			if (context)
				resources.defer(() =>
					browser().lifecycle(context, () => contextResources.disposeAsync()),
				);
			for (const { dispose } of pages.values()) resources.defer(dispose);
			await resources.disposeAsync();
		},
	};
}
