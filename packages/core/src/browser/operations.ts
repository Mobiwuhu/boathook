import { AsyncLocalStorage } from "node:async_hooks";
import { CommandError } from "@boathook/plugin-sdk";
import type {
	BrowserContext,
	Dialog,
	Page,
	Route,
	WebSocketRoute,
} from "playwright";
import type { PageDialogs, PendingDialog } from "./dialogs.ts";
import {
	type BrowserMethod,
	type Callback,
	PlaywrightViews,
	type BrowserResource as Resource,
} from "./playwright-views.ts";

class Operation {
	accepting = true;
	private readonly pending = new Set<Promise<void>>();
	private readonly dialogs = new Set<PendingDialog>();
	private cancelled = false;

	constructor(
		readonly resource: Resource,
		readonly signal: AbortSignal | undefined,
		readonly lifecycle: boolean,
	) {}

	track<T>(invoke: () => T): T {
		const receipt = Promise.withResolvers<void>();
		this.pending.add(receipt.promise);
		const settled = () => {
			this.pending.delete(receipt.promise);
			receipt.resolve();
		};
		try {
			const result = invoke();
			if (isPromise(result))
				void Promise.resolve(result).then(settled, settled);
			else settled();
			return result;
		} catch (error) {
			settled();
			throw error;
		}
	}

	ownDialog(pending: PendingDialog): void {
		this.dialogs.add(pending);
		this.track(() => pending.settled);
		const settled = () => this.dialogs.delete(pending);
		void pending.settled.then(settled, settled);
		if (this.cancelled) pending.answer({ action: "dismiss" });
	}

	cancel = (): void => {
		this.cancelled = true;
		for (const dialog of this.dialogs) dialog.answer({ action: "dismiss" });
	};

	async drain(): Promise<void> {
		while (this.pending.size) await Promise.all(this.pending);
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

const listenerMethods = new Set([
	"on",
	"once",
	"addListener",
	"prependListener",
	"prependOnceListener",
]);
const removalMethods = new Set(["off", "removeListener", "unroute"]);
const handlerMethods = new Set([
	"route",
	"routeWebSocket",
	"exposeBinding",
	"exposeFunction",
]);
const cleanupMethods = new Set([
	...removalMethods,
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
const modalSafeMethods = new Set([
	...cleanupMethods,
	"url",
	"type",
	"message",
	"defaultValue",
	"page",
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
	"type",
	"message",
	"defaultValue",
]);

type PageLifecycle = {
	adoptPage?: (page: Page) => void | Promise<void>;
	closePage?: (page: Page, options?: { reason?: string }) => Promise<void>;
};

function requiresDialogAnswer(): CommandError {
	return new CommandError(
		"DIALOG_PENDING",
		"This tab is waiting for a dialog answer. Use dialog accept or dialog dismiss.",
	);
}

export class BrowserOperations {
	private readonly current = new AsyncLocalStorage<{
		operation: Operation;
		observationOnly?: boolean;
	}>();
	private readonly active = new Map<Resource, Operation>();
	private readonly dialogs = new Map<Page, PageDialogs>();
	private readonly adopted = new WeakMap<Page, Promise<void>>();
	private readonly views = new PlaywrightViews(
		(value, fallback) => this.resourceFor(value, fallback),
		(method, resource, args) => this.call(method, resource, args),
	);

	constructor(
		private readonly context: BrowserContext,
		private readonly pages: PageLifecycle = {},
	) {}

	attach(page: Page, dialogs: PageDialogs): void {
		this.dialogs.set(page, dialogs);
		dialogs.attach(() => this.owner(page));
		page.once("close", () => this.dialogs.delete(page));
		const owner = this.owner(page);
		if (owner) dialogs.pending?.claim(owner);
	}

	private owner(page: Page): Operation | undefined {
		return this.active.get(page) ?? this.active.get(this.context);
	}

	async run<T>(
		resource: Resource,
		signal: AbortSignal | undefined,
		invoke: (signal: AbortSignal) => T,
	): Promise<Awaited<T>> {
		signal?.throwIfAborted();
		const page = resource === this.context ? undefined : (resource as Page);
		if (page ? this.owner(page) : this.active.size) {
			throw new Error("Overlapping browser operations for the same resource");
		}
		const cancellation = new AbortController();
		const operation = new Operation(resource, cancellation.signal, false);
		const cancel = () => {
			// An abort callback may release input held by this operation.
			this.current.run({ operation }, () => cancellation.abort(signal?.reason));
		};
		signal?.addEventListener("abort", cancel, { once: true });
		this.active.set(resource, operation);
		if (page) this.dialogs.get(page)?.pending?.claim(operation);
		else
			for (const dialogs of this.dialogs.values())
				dialogs.pending?.claim(operation);
		try {
			if (page && this.dialogs.get(page)?.blocking)
				return await this.execute(operation, async () => {
					await this.waitForDialogs(page, cancellation.signal);
					return invoke(cancellation.signal);
				});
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
		const owner = this.active.get(affected) ?? this.active.get(this.context);
		const run = () =>
			this.execute(new Operation(resource, undefined, true), invoke);
		return owner ? owner.track(run) : run();
	}

	private async execute<T>(
		operation: Operation,
		invoke: () => T,
	): Promise<Awaited<T>> {
		const { signal, cancel } = operation;
		signal?.addEventListener("abort", cancel, { once: true });
		try {
			const result = this.current.run({ operation }, invoke);
			return isPromise(result)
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
	}

	expose<T extends Resource>(resource: T): T {
		return this.views.wrap(resource, resource) as T;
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

	private authorize(resource: Resource, method: string): Operation {
		const execution = this.current.getStore();
		if (
			!execution ||
			!(execution.observationOnly
				? observationMethods.has(method)
				: execution.operation.accepting)
		)
			throw new CommandError(
				"BROWSER_OPERATION_ENDED",
				"The browser operation has ended.",
			);
		const { operation } = execution;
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
				"The browser operation does not own this resource.",
			);
		if (!execution.observationOnly && !cleanupMethods.has(method))
			operation.signal?.throwIfAborted();
		return operation;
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

	private async waitForDialogs(
		page: Page,
		signal?: AbortSignal,
	): Promise<void> {
		for (
			let blocking = this.dialogs.get(page)?.blocking;
			blocking;
			blocking = this.dialogs.get(page)?.blocking
		)
			await blocking;
		signal?.throwIfAborted();
	}

	private call(
		method: BrowserMethod,
		resource: Resource,
		args: unknown[],
	): unknown {
		const { target, name, invoke } = method;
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
					"This operation owns a browser context. Use its pages and methods.",
				);
			// Opening a CDP session through Context addresses the Page or Frame argument.
			const attachment =
				name === "newCDPSession" && target === this.context
					? args[0]
					: undefined;
			if (attachment && typeof attachment === "object")
				resource = this.views.resource(attachment, resource);
			const operation = this.authorize(resource, name);
			const input = this.views.arguments(args, (argument) =>
				this.authorize(argument, name),
			);
			return operation.track(() => {
				const dispatch = () => this.invoke(operation, method, resource, input);
				const page = resource === this.context ? undefined : (resource as Page);
				let result: unknown;
				if (
					page &&
					!operation.lifecycle &&
					!modalSafeMethods.has(name) &&
					invoke.constructor.name === "AsyncFunction"
				) {
					result = (async () => {
						await this.ready(page);
						await this.waitForDialogs(page, operation.signal);
						return dispatch();
					})();
				} else {
					result = dispatch();
				}
				if (!isPromise(result)) return this.views.wrap(result, resource);
				return Promise.resolve(result).then(async (value) => {
					if (!operation.lifecycle && value && typeof value === "object") {
						const page = this.pageFor(value);
						if (page === value) await this.ready(page);
					}
					return this.views.wrap(value, resource);
				});
			});
		} catch (error) {
			if (invoke.constructor.name !== "AsyncFunction") throw error;
			const rejected = Promise.reject(error);
			void rejected.catch(() => {});
			return rejected;
		}
	}

	private invoke(
		operation: Operation,
		method: BrowserMethod,
		resource: Resource,
		args: unknown[],
	): unknown {
		const { target, name, invoke, listeners } = method;
		if (target === this.context && name === "close")
			throw new CommandError(
				"BROWSER_OPERATION_SCOPE",
				"Use boathook stop to close the session's browser context.",
			);
		if (name === "emit")
			throw new CommandError(
				"BROWSER_OPERATION_SCOPE",
				"Only the browser can emit its events.",
			);
		if (name === "removeAllListeners")
			return listeners.clear(target, args[0], args[1], operation.lifecycle);
		if (name === "off" || name === "removeListener") {
			const wrapped = listeners.off(
				args[0],
				args[1] as Callback,
				operation.lifecycle,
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
				dialogs?.blocking &&
				!operation.lifecycle &&
				!modalSafeMethods.has(name)
			)
				throw requiresDialogAnswer();
			if (
				target === resource &&
				name === "close" &&
				!operation.lifecycle &&
				this.pages.closePage
			) {
				const options = args[0] as Parameters<Page["close"]>[0];
				if (options?.runBeforeUnload)
					throw new CommandError(
						"BROWSER_OPERATION_SCOPE",
						"Managed pages close without a beforeunload prompt.",
					);
				return this.pages.closePage(resource as Page, options);
			}
		}
		this.bindCallbacks(operation, method, resource, args);
		return Reflect.apply(invoke, target, args);
	}

	private bindCallbacks(
		operation: Operation,
		{ target, name: method, listeners, handlers }: BrowserMethod,
		resource: Resource,
		args: unknown[],
	): void {
		const bind =
			(
				callback: Callback,
				role: "listener" | "handler" | "predicate",
			): Callback =>
			(...values) => {
				const call = () => {
					const input = values.map((value) => this.views.wrap(value, resource));
					if (
						method === "exposeBinding" &&
						values[0] &&
						typeof values[0] === "object"
					) {
						input[0] = Object.fromEntries(
							Object.entries(values[0]).map(([key, value]) => [
								key,
								this.views.wrap(value, resource),
							]),
						);
					}
					return Reflect.apply(
						callback,
						this.views.wrap(target, resource),
						input,
					);
				};
				if (role === "predicate") {
					// An already dispatched wait may still need to inspect its event.
					const observationOnly =
						!operation.accepting || operation.signal?.aborted;
					return operation.track(() =>
						this.current.run({ operation, observationOnly }, call),
					);
				}
				if (operation.accepting)
					return operation.track(() => this.current.run({ operation }, call));
				if (operation.lifecycle) {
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
				args[1] = listeners.add(args[0], callback, bind(callback, "listener"), {
					once,
					prepend,
					lifecycle: operation.lifecycle,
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
