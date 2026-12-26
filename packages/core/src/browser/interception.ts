import { basename } from "node:path";
import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import type { Page, Route } from "playwright";
import { resolveTimeout } from "../runtime/timeout.ts";
import { Handler, type SocketWrite } from "./handler.ts";
import { serveHttp } from "./http-route.ts";
import type { InterceptionTrace, PageDiagnostics } from "./page-diagnostics.ts";
import { assertDriver, coreBundle } from "./patchright.ts";
import { registerSocketRoute, serveSocket } from "./websocket-route.ts";

export type RuleOptions = {
	method?: string;
	types?: Set<string>;
	handler?: string;
	abort?: boolean;
	passthrough?: boolean;
	status: number;
	body: string;
	contentType: string;
	allowOrigin?: string;
};
export class Rule {
	readonly id = crypto.randomUUID();
	readonly httpPattern?: RegExp;
	readonly sockets = new Map<
		string,
		{ close: (code?: string) => void; inject: (message: SocketWrite) => void }
	>();
	handler?: Handler;
	removed = false;
	detach?: () => Promise<void>;
	private readonly counts = {
		matched: 0,
		pending: 0,
		mocked: 0,
		fetched: 0,
		continued: 0,
		aborted: 0,
		failed: 0,
		fallback: 0,
	};
	readonly messages = { handled: 0, dropped: 0, failed: 0 };
	private lastRequestId?: string;
	private lastError?: { code: string; requestId?: string };
	constructor(
		readonly pattern: string,
		readonly options: RuleOptions,
	) {
		if (!options.types?.has("websocket")) {
			const resolveGlobToRegexPattern =
				coreBundle().iso?.resolveGlobToRegexPattern;
			assertDriver(typeof resolveGlobToRegexPattern === "function");
			this.httpPattern = new RegExp(
				resolveGlobToRegexPattern(undefined, pattern),
			);
		}
	}
	begin(id?: string) {
		this.lastRequestId = id;
		this.counts.matched++;
		this.counts.pending++;
	}
	fail(code: string, requestId?: string) {
		this.lastError = { code, requestId };
	}
	finish(outcome: InterceptionTrace["outcome"], id?: string, error?: string) {
		this.counts.pending--;
		this.counts[outcome]++;
		if (error) this.fail(error, id);
	}
	describe(history: PageDiagnostics) {
		const {
			abort,
			passthrough,
			handler,
			types,
			status,
			contentType,
			method,
			allowOrigin,
		} = this.options;
		const retained = (id?: string) => (id && history.detail(id) ? id : null);
		return {
			pattern: this.pattern,
			ruleId: this.id,
			state: this.handler?.fault ? "faulted" : "active",
			method,
			allowOrigin,
			resourceTypes: types && [...types],
			...(abort
				? { action: "abort", abort: true }
				: passthrough
					? { action: "passthrough", passthrough: true }
					: handler
						? { action: "handler", handler: basename(handler) }
						: { action: "mock", status, contentType }),
			...this.counts,
			...(types?.has("websocket") && {
				messages: { ...this.messages },
				connections: this.sockets.size,
			}),
			lastRequestId: retained(this.lastRequestId),
			lastError:
				this.lastError &&
				(!this.lastError.requestId || retained(this.lastError.requestId))
					? this.lastError
					: null,
		};
	}
	closeSockets(code?: string) {
		const ids = [...this.sockets.keys()];
		for (const socket of this.sockets.values()) socket.close(code);
		return ids;
	}
	dispose() {
		this.removed = true;
		const ids = this.closeSockets();
		this.handler?.stop();
		return ids;
	}
	async retire() {
		const ids = this.dispose();
		await this.detach?.();
		return ids;
	}
}

function sameScope(a: RuleOptions, b: RuleOptions) {
	return (
		a.method === b.method &&
		a.types?.size === b.types?.size &&
		(!a.types || [...a.types].every((type) => b.types?.has(type)))
	);
}
export class Interception {
	private readonly rules = new Map<string, Rule>();
	private readonly timeout: number;
	private readonly lifetime = new AbortController();
	constructor(
		private readonly page: Page,
		readonly tabId: string,
		private readonly history: PageDiagnostics,
		options: { timeout?: number; canFetch?: () => boolean },
	) {
		this.timeout = resolveTimeout(options.timeout);
		this.canFetch = options.canFetch ?? (() => true);
	}
	private readonly canFetch: () => boolean;
	private readonly inFlight = new Set<Promise<void>>();
	private hasHttp() {
		return Array.from(this.rules.values()).some((rule) => rule.httpPattern);
	}
	// One driver route per tab. A native fallback between independently removed
	// routes could skip both versions of a replaced rule and release a POST.
	private readonly dispatch = async (route: Route) => {
		const rules = Array.from(this.rules.values()).reverse();
		const done = serveHttp(
			route,
			rules,
			this.history,
			this.timeout,
			this.canFetch,
		);
		this.inFlight.add(done);
		try {
			await done;
		} finally {
			this.inFlight.delete(done);
		}
	};
	private async detachHttp() {
		// Fetch.disable can resume a paused POST. Wait for its abort first.
		await Promise.all(this.inFlight);
		await this.page.unroute("**/*", this.dispatch);
	}
	list() {
		return Array.from(this.rules.values(), (r) => ({
			tabId: this.tabId,
			...r.describe(this.history),
		}));
	}
	async add(pattern: string, options: RuleOptions, signal?: AbortSignal) {
		signal = signal
			? AbortSignal.any([signal, this.lifetime.signal])
			: this.lifetime.signal;
		signal.throwIfAborted();
		const old = this.rules.get(pattern);
		if (old && !sameScope(old.options, options))
			throw new CommandError(
				"INTERCEPT_CONFLICT",
				t("commands.intercept.conflict", { pattern }),
				2,
			);
		const rule = new Rule(pattern, options);
		let closedConnectionIds: string[] = [];
		let installingHttp = false;
		try {
			if (options.handler) {
				rule.handler = new Handler(
					(code) => {
						if (!rule.removed) {
							rule.fail(code);
							rule.closeSockets(code);
						}
					},
					(key, output) => rule.sockets.get(key)?.inject(output),
				);
				try {
					await rule.handler.call(
						{ kind: "load", file: options.handler },
						this.timeout,
						undefined,
						signal,
					);
				} catch (error) {
					signal?.throwIfAborted();
					throw new CommandError(
						"HANDLER_LOAD_FAILED",
						t("commands.intercept.loadFailed", {
							file: options.handler,
							code: typeof error === "string" ? error : "LOAD_FAILED",
						}),
						2,
					);
				}
			}
			signal?.throwIfAborted();
			if (options.types?.has("websocket")) {
				rule.detach = await registerSocketRoute(this.page, pattern, (ws) =>
					serveSocket(ws, rule, this.history.sockets, this.timeout),
				);
			} else if (!this.hasHttp()) {
				installingHttp = true;
				await this.page.route("**/*", this.dispatch);
			}
			signal?.throwIfAborted();
			if (old) closedConnectionIds = await old.retire();
		} catch (error) {
			await rule.retire().catch(() => {});
			if (installingHttp) await this.detachHttp().catch(() => {});
			throw error;
		}
		this.rules.delete(pattern);
		this.rules.set(pattern, rule);
		return {
			tabId: this.tabId,
			...rule.describe(this.history),
			replacedRuleId: old?.id ?? null,
			closedConnectionIds,
		};
	}
	async remove(pattern?: string) {
		if (pattern !== undefined && !this.rules.has(pattern))
			throw new CommandError(
				"INTERCEPT_NOT_FOUND",
				t("commands.intercept.noInterceptRule", { pattern }),
				2,
			);
		const ruleIds: string[] = [],
			closedConnectionIds: string[] = [];
		for (const [key, rule] of this.rules) {
			if (pattern !== undefined && key !== pattern) continue;
			closedConnectionIds.push(...(await rule.retire()));
			this.rules.delete(key);
			if (rule.httpPattern && !this.hasHttp()) await this.detachHttp();
			ruleIds.push(rule.id);
		}
		return { tabId: this.tabId, pattern, ruleIds, closedConnectionIds };
	}
	dispose() {
		this.lifetime.abort();
		for (const rule of this.rules.values()) rule.dispose();
		this.rules.clear();
	}
}
