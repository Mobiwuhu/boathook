import { Readable } from "node:stream";
import type { BrowserContext, Page } from "playwright";
import { BrowserListeners } from "./listeners.ts";

export type BrowserResource = BrowserContext | Page;
export type Callback = (...args: unknown[]) => unknown;
type CallKind = "sync" | "promise" | "clearListeners";

// Patchright wraps these async methods in ordinary functions. We need their
// return shape before dispatch, without probing a method that can mutate a page.
const wrappedPromises = new Set([
	"allHeaders",
	"body",
	"boundingBox",
	"clear",
	"connect",
	"dblclick",
	"evaluate",
	"evaluateHandle",
	"fetch",
	"headerValue",
	"launch",
	"launchPersistentContext",
	"newPage",
	"removeLocatorHandler",
	"route",
	"routeWebSocket",
	"screenshot",
	"scrollIntoViewIfNeeded",
	"selectText",
	"start",
	"startChunk",
	"startHar",
	"stop",
	"stopChunk",
	"stopHar",
	"unroute",
	"unrouteAll",
	"waitForEvent",
	"waitForLoadState",
	"waitForNavigation",
	"waitForRequest",
	"waitForResponse",
]);

export function callKind(
	target: object,
	name: string,
	invoke: Callback,
): CallKind {
	if (name === "removeAllListeners") return "clearListeners";
	if (invoke.constructor.name === "AsyncFunction" || wrappedPromises.has(name))
		return "promise";
	// Request wraps headersArray. APIResponse reads a local array synchronously.
	if (name === "headersArray" && "allHeaders" in target) return "promise";
	return "sync";
}

export type BrowserMethod = {
	kind: CallKind;
	target: object;
	name: string;
	invoke: Callback;
	listeners: BrowserListeners;
	handlers: WeakMap<Callback, Callback>;
};

function isRecord(value: object): value is Record<string, unknown> {
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

function isData(value: object): boolean {
	return (
		isRecord(value) ||
		ArrayBuffer.isView(value) ||
		value instanceof ArrayBuffer ||
		value instanceof Date ||
		value instanceof Error ||
		value instanceof RegExp ||
		value instanceof URL ||
		value instanceof Readable
	);
}

/** Keeps Playwright object identities stable at the command and hook boundaries. */
export class PlaywrightProxies {
	private readonly proxies = new WeakMap<object, object>();
	private readonly originals = new WeakMap<
		object,
		{ value: object; resource: BrowserResource }
	>();

	constructor(
		private readonly identify: (
			value: object,
			fallback: BrowserResource,
		) => BrowserResource,
		private readonly call: (
			method: BrowserMethod,
			resource: BrowserResource,
			args: unknown[],
		) => unknown,
	) {}

	resource(value: object, fallback: BrowserResource): BrowserResource {
		return (
			this.originals.get(value)?.resource ?? this.identify(value, fallback)
		);
	}

	unwrapArguments(
		values: unknown[],
		check: (resource: BrowserResource) => void,
	): unknown[] {
		// Playwright accepts handles nested in evaluate arguments and screenshot masks.
		const seen = new WeakMap<object, object>();
		const unwrap = (value: unknown): unknown => {
			if (value === null || typeof value !== "object") return value;
			const original = this.originals.get(value);
			if (original) {
				check(original.resource);
				return original.value;
			}
			if (!Array.isArray(value) && !isRecord(value)) return value;
			const cached = seen.get(value);
			if (cached) return cached;
			const result: object = Array.isArray(value)
				? []
				: Object.create(Object.getPrototypeOf(value));
			seen.set(value, result);
			for (const [key, child] of Object.entries(value))
				Object.defineProperty(result, key, {
					value: unwrap(child),
					configurable: true,
					writable: true,
					enumerable: true,
				});
			return result;
		};
		return values.map(unwrap);
	}

	wrap(value: unknown, fallback: BrowserResource): unknown {
		if (value === null || typeof value !== "object") return value;
		if (Array.isArray(value))
			return value.map((item) => this.wrap(item, fallback));
		if (value instanceof Map)
			return new Map(
				Array.from(value, ([key, item]) => [key, this.wrap(item, fallback)]),
			);
		const existing = this.proxies.get(value);
		if (existing) return existing;
		if (this.originals.has(value)) return value;
		const resource = this.identify(value, fallback);
		if (value !== resource && isData(value)) return value;
		const methods = new Map<string, Callback>();
		const listeners = new BrowserListeners();
		const handlers = new WeakMap<Callback, Callback>();
		const proxy = new Proxy(value, {
			get: (target, property) => {
				if (typeof property === "string" && property.startsWith("_"))
					return undefined;
				const member: unknown = Reflect.get(target, property);
				if (typeof member !== "function" || typeof property !== "string")
					return this.wrap(member, resource);
				if (property === "constructor") return member;
				let call = methods.get(property);
				if (!call) {
					const invoke = member as Callback;
					const method = {
						target,
						name: property,
						kind: callKind(target, property, invoke),
						invoke,
						listeners,
						handlers,
					};
					call = (...args) => this.call(method, resource, args);
					methods.set(property, call);
				}
				return call;
			},
		});
		this.proxies.set(value, proxy);
		this.originals.set(proxy, { value, resource });
		return proxy;
	}
}
