import {
	type BoathookPlugin,
	type CommandContext,
	CommandError,
	isCommandError,
	type PluginCapabilities,
	type PluginCommand,
	type PluginConfig,
	type PluginPage,
	type PluginSessionContext,
	pluginError,
	pluginResponse,
} from "@boathook/plugin-sdk";
import { z } from "incur";
import type { BrowserContext, Page } from "playwright";
import type { NetworkRuleStore } from "../browser/network-rules.ts";
import {
	enabledPluginSpecs,
	inspectConfig,
	revisionConfig,
	type SessionConfig,
} from "../config/session.ts";
import { CustomReporterRegistry } from "../flows/custom-reporter.ts";
import { isFlowReporter } from "../flows/reporters.ts";
import {
	pluginInfoCommand,
	type Request,
	runtimeConfigCommand,
} from "../ipc/protocol.ts";
import { jsonResponse, type Response } from "../ipc/result.ts";
import { commandWords, type SessionPluginManifest } from "./manifest.ts";
import { loadProductPlugin, validateRuntimeOptions } from "./modules.ts";

const savedOptions = z.json().optional();

type PluginInvocation = {
	sessionContext: BrowserContext;
	request: Request;
	executionDeadline?: number;
	signal?: AbortSignal;
};
type PagePluginInvocation = PluginInvocation & { page: Page };
type SessionPluginCommand = {
	timeoutExempt?: boolean;
	schedule?: "control";
} & (
	| {
			scope: "session";
			target?: never;
			run: (invocation: PluginInvocation) => Promise<Response>;
	  }
	| {
			scope: "session";
			target: "page";
			run: (invocation: PagePluginInvocation) => Promise<Response>;
	  }
	| {
			scope: "page";
			target?: never;
			run: (invocation: PagePluginInvocation) => Promise<Response>;
	  }
);
type LoadedPlugin = { plugin: BoathookPlugin; state: PluginSessionContext };
type BrowserPluginCapabilities = Omit<PluginCapabilities, "networkRules"> & {
	networkRules?: Pick<NetworkRuleStore, "forPlugin">;
};

export type SessionPluginHost = Awaited<
	ReturnType<typeof createSessionPlugins>
>;

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

async function runPluginHandler(id: string, run: () => Promise<Response>) {
	try {
		return await run();
	} catch (error) {
		if (isCommandError(error)) return pluginError(error);
		return {
			ok: false as const,
			error: `Plugin '${id}' error: ${errorMessage(error)}`,
		};
	}
}

function bindPage(page: Page): PluginPage {
	return Object.freeze<PluginPage>({
		url: () => page.url(),
		title: () => page.title(),
		evaluate<Result, Arg>(
			...args: Parameters<typeof page.evaluate<Result, Arg>>
		) {
			return page.evaluate<Result, Arg>(...args);
		},
		async evaluateHandle<Result, Arg>(
			...args: Parameters<typeof page.evaluateHandle<Result, Arg>>
		) {
			const handle = await page.evaluateHandle<Result, Arg>(...args);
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
	commandConfig: PluginConfig,
	persistConfig: (config: SessionConfig) => Promise<void>,
) {
	let applied = initialConfig;
	let url: string | undefined;
	let rollbackFailed: string | undefined;
	const plugins = new Map<string, LoadedPlugin>();
	const commands = new Map<string, SessionPluginCommand>();
	const pageFacades = new WeakMap<Page, PluginPage>();
	const info: SessionPluginManifest[] = [];
	const customReporters = new CustomReporterRegistry();

	function commandMetadata({
		request,
		executionDeadline,
		signal,
	}: PluginInvocation) {
		return {
			args: [...request.args],
			executionDeadline,
			signal,
			request: {
				session: request.session,
				json: request.json,
				timeout: request.timeout,
			},
		};
	}

	function commandContext(
		invocation: PluginInvocation,
		state: PluginSessionContext,
	) {
		return {
			...commandMetadata(invocation),
			...state,
			context: invocation.sessionContext,
			config: commandConfig,
		};
	}

	function pageCommandContext(
		invocation: PagePluginInvocation,
		state: PluginSessionContext,
	): CommandContext {
		const { page } = invocation;
		let facade = pageFacades.get(page);
		if (!facade) {
			facade = bindPage(page);
			pageFacades.set(page, facade);
		}
		return {
			...commandMetadata(invocation),
			options: structuredClone(state.options),
			page: facade,
		};
	}

	async function saveOptions(
		{ plugin, state }: LoadedPlugin,
		context: BrowserContext,
		value: unknown,
	): Promise<void> {
		const candidate = savedOptions.safeParse(value);
		if (!candidate.success)
			throw new CommandError(
				"INVALID_PLUGIN_OPTIONS",
				`插件 ${plugin.name} 需要返回可保存为 JSON 的配置。`,
			);
		const options = validateRuntimeOptions(plugin, candidate.data);
		const { revision: _revision, ...config } = applied;
		const next = revisionConfig({
			...config,
			plugins: config.plugins.map((spec) =>
				spec.id === plugin.name ? { ...spec, options: candidate.data } : spec,
			),
		});
		const update = plugin.hooks?.updateOptions;
		if (!update)
			throw new Error(`插件 ${plugin.name} 缺少 updateOptions 钩子。`);
		let undo: () => Promise<void>;
		try {
			undo = await update({ ...state, url, context, options });
		} catch (error) {
			if (isCommandError(error) && error.code === "CONFIG_ROLLBACK_FAILED")
				rollbackFailed = plugin.name;
			throw error;
		}
		try {
			await persistConfig(next);
		} catch (error) {
			try {
				await undo();
			} catch {
				rollbackFailed = plugin.name;
				throw new CommandError(
					"CONFIG_ROLLBACK_FAILED",
					`插件 ${plugin.name} 的配置恢复未完成，请重启会话。`,
					1,
				);
			}
			throw error;
		}
		applied = next;
		state.options = options;
	}

	function registerCommand(loaded: LoadedPlugin, command: PluginCommand) {
		const { plugin, state } = loaded;
		const { scope, target, timeoutExempt } = command;
		const name = [plugin.name, ...commandWords(command)].join(":");
		if (scope === "page") {
			const { handler } = command;
			commands.set(name, {
				scope,
				timeoutExempt,
				run: (invocation) =>
					runPluginHandler(plugin.name, () =>
						handler(pageCommandContext(invocation, state)),
					),
			});
			return;
		}
		if (target === "page") {
			const { handler } = command;
			commands.set(name, {
				scope,
				target,
				timeoutExempt,
				run: (invocation) =>
					runPluginHandler(plugin.name, () =>
						handler({
							...commandContext(invocation, state),
							page: invocation.page,
						}),
					),
			});
			return;
		}
		const { configure, handler } = command;
		commands.set(name, {
			scope,
			timeoutExempt,
			async run(invocation) {
				if (handler)
					return runPluginHandler(plugin.name, () =>
						handler(commandContext(invocation, state)),
					);
				try {
					if (rollbackFailed)
						throw new CommandError(
							"RESTART_REQUIRED",
							"上一次配置回滚未完成，请重启会话。",
						);
					const spec = applied.plugins.find(({ id }) => id === plugin.name);
					const result = await configure(
						invocation.request.args,
						structuredClone(spec?.options),
					);
					const response = pluginResponse(result.data);
					await saveOptions(loaded, invocation.sessionContext, result.options);
					return response;
				} catch (error) {
					return pluginError(error);
				}
			},
		});
	}

	for (const spec of enabledPluginSpecs(initialConfig)) {
		const { plugin, manifest } = await loadProductPlugin(spec.entry, spec.id);
		if (plugins.has(spec.id))
			throw new CommandError("INVALID_PLUGIN", `插件 ${spec.id} 重复。`);
		const state: PluginSessionContext = {
			options: validateRuntimeOptions(plugin, spec.options),
			sessionState: {},
			capabilities: {},
		};
		const loaded = { plugin, state };
		plugins.set(spec.id, loaded);
		info.push({ ...manifest, entry: spec.entry, source: spec.source });
		for (const command of plugin.commands ?? [])
			registerCommand(loaded, command);
		for (const reporter of plugin.reporters ?? []) {
			if (isFlowReporter(reporter.name) || customReporters.has(reporter.name))
				throw new CommandError(
					"INVALID_PLUGIN",
					`插件 ${spec.id} 的报告器 ${reporter.name} 已被使用。`,
				);
			customReporters.register(reporter);
		}
	}
	commands.set(pluginInfoCommand, {
		scope: "session",
		// The CLI reads these fixed manifests before it can submit a command.
		schedule: "control",
		async run() {
			return jsonResponse(info);
		},
	});
	commands.set(runtimeConfigCommand, {
		scope: "session",
		async run({
			request: {
				args: [id],
			},
		}) {
			try {
				return jsonResponse(inspectConfig(applied, id, rollbackFailed));
			} catch (error) {
				return pluginError(error);
			}
		},
	});
	return {
		command: (name: string) => commands.get(name),
		manifest: (id: string) => info.find((entry) => entry.id === id),
		customReporters,
		async initialize(entryUrl?: string) {
			url = entryUrl;
			const errors: string[] = [];
			for (const { plugin, state } of plugins.values()) {
				try {
					await plugin.hooks?.init?.({ ...state, url, config: commandConfig });
				} catch (error) {
					errors.push(
						`Plugin '${plugin.name}': init hook failed: ${errorMessage(error)}`,
					);
				}
			}
			if (errors.length)
				throw new CommandError("PLUGIN_INIT_FAILED", errors.join("\n"), 1);
		},
		async prepareContext(
			context: BrowserContext,
			capabilities: BrowserPluginCapabilities = {},
		) {
			for (const [id, { plugin, state }] of plugins) {
				state.capabilities = {
					networkRules: capabilities.networkRules?.forPlugin(id),
					networkObservation: capabilities.networkObservation,
				};
				await plugin.hooks?.prepareContext?.({ ...state, url, context });
			}
		},
		async preparePage(page: Page) {
			for (const { plugin, state } of plugins.values())
				await plugin.hooks?.preparePage?.({ ...state, url, page });
		},
		async beforeCommand(invocation: PagePluginInvocation) {
			for (const { plugin, state } of plugins.values()) {
				const hook = plugin.hooks?.beforeCommand;
				if (!hook) continue;
				invocation.signal?.throwIfAborted();
				try {
					const response = await hook({
						...pageCommandContext(invocation, state),
						command: invocation.request.cmd,
					});
					if (response) return response;
				} catch (error) {
					return {
						ok: false as const,
						error: `Plugin '${plugin.name}' beforeCommand hook failed: ${errorMessage(error)}`,
					};
				}
			}
		},
		async afterCommand(invocation: PagePluginInvocation, response: Response) {
			const observed = Object.freeze({ ...response });
			for (const { plugin, state } of plugins.values()) {
				const hook = plugin.hooks?.afterCommand;
				if (!hook) continue;
				try {
					await hook({
						...pageCommandContext(invocation, state),
						command: invocation.request.cmd,
						response: observed,
					});
				} catch {
					// A failing observer does not suppress later hooks.
				}
			}
		},
		async cleanup() {
			for (const { plugin, state } of plugins.values()) {
				try {
					await plugin.hooks?.cleanup?.({ ...state, url });
				} catch {
					// Continue shutting down after an individual hook fails.
				}
			}
		},
	};
}
