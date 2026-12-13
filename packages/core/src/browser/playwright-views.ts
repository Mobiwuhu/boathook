import { Readable } from "node:stream";
import type { BrowserContext, Page } from "playwright";
import { BrowserListeners } from "./listeners.ts";

export type BrowserResource = BrowserContext | Page;
export type Callback = (...args: unknown[]) => unknown;
export type BrowserMethod = {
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
export class PlaywrightViews {
	private readonly views = new WeakMap<object, object>();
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

	arguments(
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
		const existing = this.views.get(value);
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
					const method = {
						target,
						name: property,
						invoke: member as Callback,
						listeners,
						handlers,
					};
					call = (...args) => this.call(method, resource, args);
					methods.set(property, call);
				}
				return call;
			},
		});
		this.views.set(value, proxy);
		this.originals.set(proxy, { value, resource });
		return proxy;
	}
}
