import { AsyncLocalStorage } from "node:async_hooks";
import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import type {
	BrowserContext,
	CDPSession,
	Dialog,
	JSHandle,
	Page,
	Route,
	WebSocketRoute,
} from "playwright";
import { createLogger } from "../runtime/logger.ts";
import {
	type ExecutionScope,
	ROLLBACK_TIMEOUT_MS,
	rollbackSignal,
	SessionStop,
	waitForResult,
} from "../runtime/timeout.ts";
import type { PageDialogs, PendingDialog } from "./dialogs.ts";
import { waitForInput } from "./input-holds.ts";
import type { BrowserListeners } from "./listeners.ts";
import { mousePosition } from "./patchright.ts";
import {
	type BrowserMethod,
	type Callback,
	PlaywrightProxies,
	type BrowserResource as Resource,
} from "./playwright-proxies.ts";
import { openScriptChannel } from "./script-channel.ts";

class BrowserOperation {
	accepting = true;
	readonly listeners = new Map<BrowserListeners, object>();
	listenerFailure?: { error: unknown };
	private readonly pending = new Set<Promise<void>>();
	private readonly dialogs = new Set<PendingDialog>();
	readonly cleanup = new AbortController();
	private cleanupTimer?: ReturnType<typeof setTimeout>;
	private cancelled = false;

	constructor(
		readonly resource: Resource,
		readonly signal: AbortSignal | undefined,
		readonly lifecycle: boolean,
		readonly deadline?: number,
		private readonly notice?: (dialog: PendingDialog) => void,
	) {}

	track<T>(invoke: () => T): T {
		const receipt = Promise.withResolvers<void>();
		this.pending.add(receipt.promise);
		return onSettlement(invoke, () => {
			this.pending.delete(receipt.promise);
			receipt.resolve();
		});
	}

	listenerFailed(error: unknown): void {
		if (!this.signal?.aborted) this.listenerFailure ??= { error };
	}

	callback(invoke: () => unknown, listener = false): unknown {
		const result = invoke();
		if (!isPromise(result)) return result;
		// Only the command's wait expires. Playwright owns the actual result of
		// a predicate or route handler and must not receive our cancellation.
		const wait = this.track(() => waitForResult(this.signal, result));
		return listener ? wait : result;
	}

	dialogOpened(pending: PendingDialog): void {
		this.dialogs.add(pending);
		const settled = () => this.dialogs.delete(pending);
		void pending.settled.then(settled, settled);
		if (this.cancelled) pending.answer({ action: "dismiss" });
		else if (pending.waiting) this.notice?.(pending);
	}

	cancel = (): void => {
		if (this.cancelled) return;
		this.cancelled = true;
		// One grace period for all outstanding cleanup, including calls
		// dispatched before cancellation. Explicit stop has its own drain.
		if (!(this.signal?.reason instanceof SessionStop))
			this.cleanupTimer = setTimeout(
				() => this.cleanup.abort(),
				ROLLBACK_TIMEOUT_MS,
			);
		for (const dialog of this.dialogs) dialog.answer({ action: "dismiss" });
	};

	async drain(): Promise<void> {
		for (const [listeners, target] of this.listeners)
			listeners.clear(target, undefined, undefined, this);
		this.listeners.clear();
		while (this.pending.size) await Promise.all(this.pending);
		clearTimeout(this.cleanupTimer);
	}
}

class PageUse {
	private pending = 0;

	constructor(
		readonly operation: BrowserOperation,
		private readonly release: () => void,
	) {}

	track<T>(invoke: () => T): T {
		this.pending++;
		return this.operation.track(() =>
			onSettlement(invoke, () => {
				this.pending--;
				if (this.pending === 0) this.release();
			}),
		);
	}

	dialogOpened(dialog: PendingDialog): void {
		this.track(() =>
			waitForResult(this.operation.cleanup.signal, dialog.settled),
		);
		this.operation.dialogOpened(dialog);
	}
}

function onSettlement<T>(invoke: () => T, settled: () => void): T {
	try {
		const result = invoke();
		if (isPromise(result)) void Promise.resolve(result).then(settled, settled);
		else settled();
		return result;
	} catch (error) {
		settled();
		throw error;
	}
}

function isPromise(value: unknown): value is PromiseLike<unknown> {
	return (
		typeof (value as PromiseLike<unknown> | undefined)?.then === "function"
	);
}

function dialogObject(value: object): value is Dialog {
	const dialog = value as Dialog;
	return (
		typeof dialog.dismiss === "function" && typeof dialog.accept === "function"
	);
}

function contextObject(value: object): value is BrowserContext {
	const context = value as BrowserContext;
	return (
		typeof context.pages === "function" && typeof context.cookies === "function"
	);
}

// Only calls that allocate handles transfer ownership. In particular, a Page,
// an alias such as asElement(), or a cached response is never ours to dispose.
const handleCreators = new Set([
	"$",
	"$$",
	"elementHandle",
	"elementHandles",
	"evaluateHandle",
	"waitForSelector",
	"frameElement",
	"addScriptTag",
	"addStyleTag",
	"getProperty",
	"getProperties",
]);

export function createsHandle(target: object, name: string): boolean {
	// Locator.waitForFunction resolves to void. Only Page and Frame own a handle.
	return (
		handleCreators.has(name) ||
		(name === "waitForFunction" &&
			(("mainFrame" in target && typeof target.mainFrame === "function") ||
				("parentFrame" in target && typeof target.parentFrame === "function")))
	);
}

async function disposeHandles(value: unknown) {
	if (!value) return;
	if (!Array.isArray(value) && !(value instanceof Map))
		return (value as JSHandle).dispose();
	const handles = new Set<JSHandle>(value.values());
	// Start every release even when a sibling throws synchronously or hangs.
	await Promise.all(Array.from(handles, async (handle) => handle.dispose()));
}

// Race the raw creation once. From a successful synchronous wrap onwards the
// receiver owns cleanup, even if cancellation arrives before its next turn.
async function receiveOwned<T, R>(
	signal: AbortSignal | undefined,
	result: PromiseLike<T>,
	accept: (value: T) => R,
	release: (value: T) => Promise<void>,
): Promise<R> {
	const opening = Promise.resolve(result);
	try {
		const value = await waitForResult(signal, opening);
		if (!(signal?.reason instanceof SessionStop)) signal?.throwIfAborted();
		return accept(value);
	} catch (error) {
		// A late object may arrive after the operation and its grace period ended.
		// Its release must neither take the next page lease nor replace this error.
		void opening
			.then(
				(value) => waitForResult(rollbackSignal(), release(value)),
				() => {},
			)
			.catch(() => {
				createLogger().warn(t("browser.operations.releaseUnconfirmed"));
			});
		throw error;
	}
}

const listenerMethods = new Set([
	"on",
	"once",
	"addListener",
	"prependListener",
	"prependOnceListener",
]);
const handlerMethods = new Set([
	"route",
	"routeWebSocket",
	"exposeBinding",
	"exposeFunction",
]);
const cleanupMethods = new Set([
	"off",
	"removeListener",
	"unroute",
	"up",
	"accept",
	"dismiss",
	"detach",
	"dispose",
	"unrouteAll",
	"removeAllListeners",
	"isClosed",
	"isConnected",
]);
const observationMethods = new Set([
	"url",
	"status",
	"statusText",
	"ok",
	"method",
	"headers",
	"postData",
	"postDataJSON",
	"request",
	"isNavigationRequest",
	"resourceType",
	"page",
	"frame",
	"name",
	"parentFrame",
	"isClosed",
	"message",
	"defaultValue",
]);

function canObserve({ target, name, kind }: BrowserMethod) {
	if (kind !== "sync") return false;
	if (name !== "type") return observationMethods.has(name);
	// Dialog and ConsoleMessage read a type. Keyboard and element APIs type text.
	return (
		dialogObject(target) ||
		("args" in target &&
			typeof target.args === "function" &&
			"location" in target &&
			typeof target.location === "function" &&
			"text" in target &&
			typeof target.text === "function")
	);
}

type PageLifecycle = {
	adoptPage?: (page: Page) => void | Promise<void>;
	newScratchPage?: () => Promise<Page>;
	closePage?: (page: Page, options?: { reason?: string }) => Promise<void>;
};

type BrowserExecution = {
	owner: BrowserOperations;
	operation: BrowserOperation;
	observationOnly?: boolean;
	orderedInput?: boolean;
	persistentPage?: Page;
	beforePageDispatch?: () => void;
};

const current = new AsyncLocalStorage<BrowserExecution>();

function requireExecution(
	execution: BrowserExecution | undefined,
	method?: BrowserMethod,
) {
	if (
		!execution ||
		!(execution.observationOnly
			? method && canObserve(method)
			: execution.operation.accepting)
	)
		throw new CommandError(
			"BROWSER_OPERATION_ENDED",
			t("browser.operations.browserOperationHasEnded"),
		);
	return execution;
}

// The page proxy and native driver calls must see the same owner, including
// in a callback restored from an earlier asynchronous execution.
export function driverScope() {
	const execution = current.getStore();
	const operation = execution && requireExecution(execution).operation;
	operation?.signal?.throwIfAborted();
	return { deadline: operation?.deadline, signal: operation?.signal };
}

export function driverMousePosition(page: Page) {
	const { owner, operation } = requireExecution(current.getStore());
	const { resource, signal } = operation;
	signal?.throwIfAborted();
	if (!("mouse" in resource) || owner.expose(resource) !== page)
		throw new CommandError(
			"BROWSER_OPERATION_SCOPE",
			t("browser.operations.browserOperationDoesNotOwnThis"),
		);
	return mousePosition(resource);
}

export class BrowserOperations {
	private get execution() {
		const execution = current.getStore();
		return execution?.owner === this ? execution : undefined;
	}
	private readonly active = new Map<Resource, BrowserOperation>();
	private readonly pageUses = new Map<Page, PageUse>();
	private readonly dialogs = new Map<Page, PageDialogs>();
	private readonly adopted = new WeakMap<Page, Promise<void>>();
	private scratch?: Page;
	private readonly proxies = new PlaywrightProxies(
		(value, fallback) => this.resourceFor(value, fallback),
		(method, resource, args) => this.call(method, resource, args),
	);

	constructor(
		private readonly context: BrowserContext,
		private readonly pages: PageLifecycle = {},
	) {}

	attach(page: Page, dialogs: PageDialogs): void {
		this.dialogs.set(page, dialogs);
		// A script channel can disappear independently of its page. Only an
		// in-flight managed page call needs to follow a new dialog to settlement.
		dialogs.onOpen = (dialog) => this.pageUses.get(page)?.dialogOpened(dialog);
		page.once("close", () => this.dialogs.delete(page));
	}

	async run<T>(
		resource: Resource,
		{ signal, executionDeadline }: ExecutionScope = {},
		invoke: (signal: AbortSignal) => T,
		notice?: (dialog: PendingDialog) => void,
	): Promise<Awaited<T>> {
		signal?.throwIfAborted();
		const conflicts =
			resource === this.context
				? this.active.size > 0
				: this.active.has(resource) || this.active.has(this.context);
		if (conflicts) {
			throw new Error(
				t("browser.operations.overlappingBrowserOperationsSameResource"),
			);
		}
		const cancellation = new AbortController();
		const operation = new BrowserOperation(
			resource,
			cancellation.signal,
			false,
			executionDeadline,
			notice,
		);
		const cancel = () => {
			// An abort callback may release input held by this operation.
			current.run({ owner: this, operation }, () =>
				cancellation.abort(signal?.reason),
			);
		};
		signal?.addEventListener("abort", cancel, { once: true });
		this.active.set(resource, operation);
		try {
			return await this.execute(operation, () => invoke(cancellation.signal));
		} finally {
			signal?.removeEventListener("abort", cancel);
			this.active.delete(resource);
		}
	}

	lifecycle<T>(
		resource: Resource,
		invoke: () => T,
		affected: Resource = resource,
	): Promise<Awaited<T>> {
		const run = () =>
			this.execute(new BrowserOperation(resource, undefined, true), invoke);
		const owner =
			affected === this.context
				? this.execution?.operation
				: this.pageUses.get(affected as Page);
		if (owner instanceof PageUse) {
			// The page owns the hook. Expiring the originating command's wait
			// must not report a completed disposal to the page registry.
			const result = run();
			owner.track(() => waitForResult(owner.operation.cleanup.signal, result));
			return result;
		}
		return owner ? owner.track(run) : run();
	}

	private async execute<T>(
		operation: BrowserOperation,
		invoke: () => T,
	): Promise<Awaited<T>> {
		const { signal, cancel } = operation;
		let output: Awaited<T>;
		signal?.addEventListener("abort", cancel, { once: true });
		try {
			const result = current.run({ owner: this, operation }, invoke);
			output = isPromise(result)
				? ((await result) as Awaited<T>)
				: (result as Awaited<T>);
		} catch (error) {
			cancel();
			throw error;
		} finally {
			operation.accepting = false;
			await operation.drain();
			signal?.removeEventListener("abort", cancel);
		}
		if (operation.listenerFailure) throw operation.listenerFailure.error;
		return output;
	}

	expose<T extends Resource>(resource: T): T {
		return this.proxies.wrap(resource, resource) as T;
	}

	private closeManaged(
		page: Page,
		options: Parameters<Page["close"]>[0],
		source: "proxy" | "script",
	) {
		if (options?.runBeforeUnload) {
			const message = t(
				"browser.operations.managedPagesCloseWithoutBeforeunloadPrompt",
			);
			if (source === "script") throw new Error(message);
			throw new CommandError("BROWSER_OPERATION_SCOPE", message);
		}
		return this.pages.closePage?.(page, options) ?? page.close(options);
	}

	scriptChannel(page: Page, send: (message: unknown) => void) {
		this.authorize(this.context);
		return openScriptChannel(page, send, {
			newPage: async () => {
				const target = await this.context.newPage();
				await this.ready(target);
				return target;
			},
			close: (target, options) => this.closeManaged(target, options, "script"),
			answer: async (dialog, accept, text) => {
				const owner = dialog.page();
				if (owner)
					await this.dialogs
						.get(owner)
						?.capture(dialog)
						.answer(
							accept ? { action: "accept", text } : { action: "dismiss" },
						);
			},
		});
	}

	// A physical input owner must release its key or button after the driver
	// finishes. Ordinary input, including wheel and press, has no such owner.
	withOrderedInput<T>(run: () => T): T {
		const execution = this.authorize();
		return current.run({ ...execution, orderedInput: true }, run);
	}

	withPageDispatch<T>(beforePageDispatch: () => void, run: () => T): T {
		const execution = this.authorize();
		return current.run({ ...execution, beforePageDispatch }, run);
	}

	async withPageLifetime<T>(page: Page, run: () => T): Promise<Awaited<T>> {
		const execution = this.authorize(page);
		return execution.operation.track(() =>
			Promise.resolve(current.run({ ...execution, persistentPage: page }, run)),
		);
	}

	async withScratchPage<T>(
		run: (page: Page) => Promise<T>,
		{ reuse = false }: { reuse?: boolean } = {},
	): Promise<T> {
		const { operation } = this.authorize(this.context);
		const { newScratchPage, closePage } = this.pages;
		if (!newScratchPage || !closePage)
			throw new Error(
				t("browser.operations.scratchPagesRequireManagedBrowserPages"),
			);
		return operation.track(async () => {
			const { signal } = operation;
			let page = reuse ? this.scratch : undefined;
			if (!page || page.isClosed())
				page = await receiveOwned(
					signal,
					newScratchPage(),
					(value) => value,
					closePage,
				);
			try {
				signal?.throwIfAborted();
				return await run(this.expose(page));
			} finally {
				if (reuse && !signal?.aborted) this.scratch = page;
				else {
					if (this.scratch === page) this.scratch = undefined;
					await waitForResult(operation.cleanup.signal, closePage(page));
				}
			}
		});
	}

	private pageFor(value: object): Page | undefined {
		const page = value as Page;
		if (
			this.dialogs.has(page) ||
			(typeof page.context === "function" &&
				typeof page.mainFrame === "function")
		)
			return page;
		if (dialogObject(value)) return value.page() ?? undefined;
		if (
			"parentFrame" in value &&
			"page" in value &&
			typeof value.page === "function"
		)
			return value.page() as Page;
	}

	private resourceFor(value: object, fallback: Resource): Resource {
		const { context } = this;
		// Playwright aliases these Context resources on every Page.
		if (
			value === context.request ||
			value === context.clock ||
			value === context.tracing
		)
			return context;
		if (value === context || contextObject(value))
			return value as BrowserContext;
		return this.pageFor(value) ?? fallback;
	}

	private authorize(
		target?: Resource,
		method?: BrowserMethod,
	): BrowserExecution {
		const execution = requireExecution(this.execution, method);
		const { operation } = execution;
		const resource = target ?? operation.resource;
		if (
			(operation.resource !== this.context &&
				operation.resource !== resource) ||
			(resource !== this.context &&
				(contextObject(resource) ||
					(typeof (resource as Page).context === "function" &&
						(resource as Page).context() !== this.context)))
		)
			throw new CommandError(
				"BROWSER_OPERATION_SCOPE",
				t("browser.operations.browserOperationDoesNotOwnThis"),
			);
		if (
			!execution.observationOnly &&
			(method === undefined || !cleanupMethods.has(method.name))
		)
			operation.signal?.throwIfAborted();
		return execution;
	}

	private ready(page: Page): Promise<void> | undefined {
		if (!this.pages.adoptPage || page.context?.() !== this.context) return;
		let ready = this.adopted.get(page);
		if (!ready) {
			ready = Promise.resolve().then(() => this.pages.adoptPage?.(page));
			this.adopted.set(page, ready);
		}
		return ready;
	}

	private usePage<T>(
		page: Page,
		operation: BrowserOperation,
		invoke: () => T,
	): T {
		let use = this.pageUses.get(page);
		if (use && use.operation !== operation)
			throw new Error(t("browser.operations.overlappingWorkSameBrowserPage"));
		if (!use) {
			use = new PageUse(operation, () => this.pageUses.delete(page));
			this.pageUses.set(page, use);
		}
		return use.track(invoke);
	}

	private call(
		method: BrowserMethod,
		resource: Resource,
		args: unknown[],
	): unknown {
		const { target, name, kind } = method;
		const returnsPromise =
			kind === "clearListeners" ? Boolean(args[1]) : kind === "promise";
		const cleanup = cleanupMethods.has(name);
		try {
			if (
				"contexts" in target &&
				"newContext" in target &&
				name !== "isConnected" &&
				name !== "version" &&
				name !== "contexts"
			)
				throw new CommandError(
					"BROWSER_OPERATION_SCOPE",
					t("browser.operations.thisOperationOwnsBrowserContextUse"),
				);
			// Opening a CDP session through Context addresses the Page or Frame argument.
			const attachment =
				name === "newCDPSession" && target === this.context
					? args[0]
					: undefined;
			if (attachment && typeof attachment === "object")
				resource = this.proxies.resource(attachment, resource);
			const execution = this.authorize(resource, method);
			const { operation } = execution;
			const input = this.proxies.unwrapArguments(args, (argument) =>
				this.authorize(argument, method),
			);
			const usesPage =
				kind === "promise" && resource !== this.context && !operation.lifecycle;
			const dispatch = () => {
				if (kind === "promise" && cleanup)
					operation.cleanup.signal.throwIfAborted();
				if (
					usesPage &&
					!execution.observationOnly &&
					operation.resource === resource
				)
					execution.beforePageDispatch?.();
				const result = this.invoke(execution, method, resource, input);
				if (!isPromise(result)) return this.proxies.wrap(result, resource);
				if (attachment || createsHandle(target, name)) {
					return receiveOwned(
						operation.signal,
						result,
						(value) => this.proxies.wrap(value, resource),
						attachment
							? (value) => (value as CDPSession).detach()
							: disposeHandles,
					);
				}
				const reply = Promise.resolve(result).then(async (value) => {
					if (!operation.lifecycle && value && typeof value === "object") {
						const page = this.pageFor(value);
						if (page === value) await this.ready(page);
					}
					return this.proxies.wrap(value, resource);
				});
				if (execution.orderedInput)
					return waitForInput(operation.signal, reply);
				if (cleanup) return waitForResult(operation.cleanup.signal, reply);
				return waitForResult(operation.signal, reply);
			};
			if (!usesPage) return operation.track(dispatch);
			const page = resource as Page;
			// Cleanup and replies must remain usable while a dialog is open.
			if (cleanup || name === "bringToFront" || name === "close")
				return operation.track(dispatch);
			this.dialogs.get(page)?.assertUnblocked();
			return this.usePage(page, operation, async () => {
				const ready = this.ready(page);
				if (ready) await waitForResult(operation.signal, ready);
				this.dialogs.get(page)?.assertUnblocked();
				operation.signal?.throwIfAborted();
				return dispatch();
			});
		} catch (error) {
			if (!returnsPromise) throw error;
			const rejected = Promise.reject(error);
			void rejected.catch(() => {});
			return rejected;
		}
	}

	private invoke(
		execution: BrowserExecution,
		method: BrowserMethod,
		resource: Resource,
		args: unknown[],
	): unknown {
		const { target, name, invoke, listeners } = method;
		const { operation } = execution;
		const persistent =
			operation.lifecycle || execution.persistentPage === resource;
		if (target === this.context && name === "close")
			throw new CommandError(
				"BROWSER_OPERATION_SCOPE",
				t("browser.operations.useSessionStopCloseSessionS"),
			);
		if (name === "emit")
			throw new CommandError(
				"BROWSER_OPERATION_SCOPE",
				t("browser.operations.onlyBrowserCanEmitItsEvents"),
			);
		if (method.kind === "clearListeners")
			return listeners.clear(
				target,
				args[0],
				args[1],
				persistent ? undefined : operation,
			);
		if (name === "off" || name === "removeListener") {
			const wrapped = listeners.off(
				args[0],
				args[1] as Callback,
				persistent ? undefined : operation,
			);
			return wrapped
				? Reflect.apply(invoke, target, [args[0], wrapped])
				: target;
		}
		if (resource !== this.context) {
			const dialogs = this.dialogs.get(resource as Page);
			if (
				dialogs &&
				dialogObject(target) &&
				(name === "accept" || name === "dismiss")
			) {
				const answer =
					name === "accept"
						? ({ action: name, text: args[0] as string | undefined } as const)
						: ({ action: name } as const);
				return dialogs.capture(target).answer(answer) ?? Promise.resolve();
			}
			if (
				target === resource &&
				name === "close" &&
				!operation.lifecycle &&
				this.pages.closePage
			) {
				return this.closeManaged(
					resource as Page,
					args[0] as Parameters<Page["close"]>[0],
					"proxy",
				);
			}
		}
		this.bindCallbacks(execution, method, resource, args, persistent);
		return Reflect.apply(invoke, target, args);
	}

	private bindCallbacks(
		execution: BrowserExecution,
		{ target, name: method, listeners, handlers }: BrowserMethod,
		resource: Resource,
		args: unknown[],
		persistent: boolean,
	): void {
		const { operation } = execution;
		const bind =
			(
				callback: Callback,
				role: "listener" | "handler" | "predicate",
			): Callback =>
			(...values) => {
				const call = () => {
					const input = values.map((value) =>
						this.proxies.wrap(value, resource),
					);
					if (
						method === "exposeBinding" &&
						values[0] &&
						typeof values[0] === "object"
					) {
						input[0] = Object.fromEntries(
							Object.entries(values[0]).map(([key, value]) => [
								key,
								this.proxies.wrap(value, resource),
							]),
						);
					}
					return Reflect.apply(
						callback,
						this.proxies.wrap(target, resource),
						input,
					);
				};
				if (role === "predicate") {
					// An already dispatched wait may still need to inspect its event.
					const observationOnly =
						execution.observationOnly ||
						!operation.accepting ||
						operation.signal?.aborted;
					return operation.callback(() =>
						current.run({ ...execution, observationOnly }, call),
					);
				}
				if (operation.accepting && !operation.signal?.aborted)
					return operation.callback(
						() => current.run(execution, call),
						role === "listener",
					);
				if (persistent) {
					const page =
						resource !== this.context
							? (resource as Page)
							: this.eventPage(values[0]);
					return this.lifecycle(resource, call, page);
				}
				if (method === "route") return (values[0] as Route).fallback();
				if (method === "routeWebSocket")
					(values[0] as WebSocketRoute).connectToServer();
			};
		if (
			(method === "onMessage" || method === "onClose") &&
			typeof args[0] === "function"
		)
			args[0] = bind(args[0] as Callback, "handler");
		if (typeof args[1] === "function") {
			const callback = args[1] as Callback;
			if (method === "unroute") args[1] = handlers.get(callback) ?? callback;
			else if (listenerMethods.has(method)) {
				const once = method === "once" || method === "prependOnceListener";
				const prepend =
					method === "prependListener" || method === "prependOnceListener";
				if (!persistent) operation.listeners.set(listeners, target);
				args[1] = listeners.add(args[0], callback, bind(callback, "listener"), {
					once,
					prepend,
					owner: persistent ? undefined : operation,
				});
			} else if (handlerMethods.has(method)) {
				const wrapped = bind(callback, "handler");
				handlers.set(callback, wrapped);
				args[1] = wrapped;
			}
		}
		const index = method === "waitForEvent" ? 1 : 0;
		if (
			["waitForEvent", "waitForRequest", "waitForResponse"].includes(method)
		) {
			const predicate = args[index];
			if (typeof predicate === "function")
				args[index] = bind(predicate as Callback, "predicate");
			else if (
				predicate &&
				typeof predicate === "object" &&
				"predicate" in predicate &&
				typeof predicate.predicate === "function"
			)
				args[index] = {
					...predicate,
					predicate: bind(predicate.predicate as Callback, "predicate"),
				};
		}
	}

	private eventPage(value: unknown): Page | undefined {
		if (!value || typeof value !== "object") return;
		const page = this.pageFor(value);
		if (page) return page;
		try {
			const request =
				"request" in value && typeof value.request === "function"
					? value.request()
					: value;
			return request?.frame?.()?.page();
		} catch {
			// A navigation route may arrive before its Frame, or from a service worker.
		}
	}
}
