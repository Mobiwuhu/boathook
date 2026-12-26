import { MIMEType } from "node:util";
import type { Request, Route } from "playwright";
import { remainingMs, stepTimeout } from "../runtime/timeout.ts";
import type { Decision, Fetched, Reply } from "./handler.ts";
import type { Rule } from "./interception.ts";
import type { InterceptionTrace, PageDiagnostics } from "./page-diagnostics.ts";

const limit = 4 * 1024 * 1024;
const invalidated = new Set([
	"content-length",
	"content-encoding",
	"transfer-encoding",
	"connection",
	"content-md5",
	"digest",
	"content-digest",
	"etag",
	"last-modified",
	"accept-ranges",
	"content-range",
	"set-cookie",
]);
const abortCodes = new Set([
	"aborted",
	"accessdenied",
	"addressunreachable",
	"blockedbyclient",
	"blockedbyresponse",
	"connectionaborted",
	"connectionclosed",
	"connectionfailed",
	"connectionrefused",
	"connectionreset",
	"internetdisconnected",
	"namenotresolved",
	"timedout",
	"failed",
]);
function responseOptions(
	request: Request,
	rule: Rule,
	reply: Reply,
	upstream?: Fetched,
) {
	const response = reply.response ? upstream : undefined;
	if (reply.response && !response) throw "INVALID_RESPONSE";
	const { json, body, contentType } = reply;
	const status = reply.status ?? response?.status ?? 200;
	if (
		!Number.isInteger(status) ||
		status < 100 ||
		status > 599 ||
		(body !== undefined && json !== undefined)
	)
		throw "INVALID_RESPONSE";
	if (
		body !== undefined &&
		typeof body !== "string" &&
		!(body instanceof Uint8Array)
	)
		throw "INVALID_RESPONSE";
	const substitute = json !== undefined || body !== undefined;
	const value =
		json !== undefined ? JSON.stringify(json) : (body ?? response?.body ?? "");
	if (!value && typeof value !== "string") throw "INVALID_RESPONSE";
	if (Buffer.byteLength(value) > limit && rule.handler)
		throw "RESPONSE_TOO_LARGE";
	const headers: Record<string, string> = Object.create(null);
	for (const [name, v] of Object.entries(response?.headers ?? {})) {
		// APIRequestContext already applied Set-Cookie. The body has been decoded.
		if (!invalidated.has(name) && !name.startsWith("access-control-"))
			headers[name] = v;
	}
	if (
		reply.headers !== undefined &&
		(typeof reply.headers !== "object" ||
			!reply.headers ||
			Array.isArray(reply.headers))
	)
		throw "INVALID_HEADERS";
	for (const [key, v] of Object.entries(reply.headers ?? {})) {
		const name = key.toLowerCase();
		if (
			!/^[!#$%&'*+.^_`|~0-9a-z-]+$/.test(name) ||
			typeof v !== "string" ||
			/[\r\n\0]/.test(v) ||
			name.startsWith("access-control-") ||
			invalidated.has(name)
		)
			throw "INVALID_HEADERS";
		headers[name] = v;
	}
	const mime =
		contentType ??
		(json !== undefined
			? "application/json"
			: (headers["content-type"] ?? "application/json"));
	if (typeof mime !== "string" || /[\r\n\0]/.test(mime))
		throw "INVALID_RESPONSE";
	try {
		new MIMEType(mime);
	} catch {
		throw "INVALID_RESPONSE";
	}
	if (response && substitute) headers["cache-control"] = "no-store";
	// Override Playwright's default Origin reflection even for an empty response.
	const allow = rule.options.allowOrigin;
	headers["access-control-allow-origin"] =
		allow && request.headers().origin === allow ? allow : "";
	headers.vary = headers.vary ? `${headers.vary}, Origin` : "Origin";
	return {
		status,
		headers,
		contentType: mime,
		body: typeof value === "string" ? value : Buffer.from(value),
	};
}

async function fetchOriginal(
	route: Route,
	deadline: number,
	trace: InterceptionTrace,
	allowed: boolean,
): Promise<Fetched> {
	const request = route.request();
	const target = URL.parse(request.url());
	if (
		!allowed ||
		request.method() !== "GET" ||
		!target ||
		!["http:", "https:"].includes(target.protocol) ||
		target.username ||
		target.password ||
		request.isNavigationRequest() ||
		request.resourceType() === "eventsource" ||
		URL.parse(request.frame().url())?.origin !== target.origin ||
		request.headers()["sec-fetch-site"] === "cross-site"
	)
		throw "FETCH_NOT_ALLOWED";
	const timeout = stepTimeout(deadline);
	trace.upstream = "unknown";
	const res = await route.fetch({ timeout, maxRedirects: 0, maxRetries: 0 });
	trace.upstream = "sent";
	try {
		const headers = res.headers();
		if (headers["content-type"]?.toLowerCase().startsWith("text/event-stream"))
			throw "UNSUPPORTED_STREAM";
		const body = await res.body();
		if (body.byteLength > limit) throw "RESPONSE_TOO_LARGE";
		return { body, status: res.status(), headers };
	} finally {
		await res.dispose();
	}
}

const deadlines = new WeakMap<Request, number>();
export async function serveHttp(
	route: Route,
	rule: Rule,
	history: PageDiagnostics,
	timeout: number,
	canFetch: () => boolean,
) {
	const request = route.request();
	const options = rule.options;
	if (
		(options.types && !options.types.has(request.resourceType())) ||
		(options.method && options.method !== request.method().toUpperCase())
	) {
		await route.fallback().catch(() => {});
		return;
	}
	const deadline = deadlines.get(request) ?? performance.now() + timeout;
	deadlines.set(request, deadline);
	const trace: InterceptionTrace = {
		ruleId: rule.id,
		outcome: "pending",
		upstream: "not_sent",
	};
	const requestId = history.recordInterception(request, trace);
	rule.begin(requestId);
	let upstream: Fetched | undefined;
	try {
		if (rule.removed) throw "REMOVED";
		let action: Decision;
		if (rule.handler) {
			const result = await rule.handler.call(
				{
					kind: "http",
					request: {
						method: request.method(),
						url: request.url(),
						resourceType: request.resourceType(),
						headers: request.headers(),
						postData: request.postData(),
					},
				},
				remainingMs(deadline),
				async () => {
					upstream = await fetchOriginal(route, deadline, trace, canFetch());
					return upstream;
				},
			);
			if (result.kind === "ready" || result.kind === "socket")
				throw "NO_DECISION";
			action = result;
		} else
			action = options.abort
				? { kind: "abort" }
				: {
						kind: "fulfill",
						reply: {
							status: options.status,
							body: options.body,
							contentType: options.contentType,
						},
					};
		if (rule.removed) throw "REMOVED";
		if (!remainingMs(deadline)) throw "TIMEOUT";
		switch (action.kind) {
			case "abort":
				if (action.code !== undefined && !abortCodes.has(action.code))
					throw "INVALID_ABORT";
				await route.abort(action.code);
				trace.outcome = "aborted";
				break;
			case "fallback":
				if (trace.upstream !== "not_sent") throw "ALREADY_SENT";
				await route.fallback();
				trace.upstream = "delegated";
				trace.outcome = "fallback";
				break;
			case "fulfill":
				await route.fulfill(
					responseOptions(request, rule, action.reply, upstream),
				);
				trace.outcome = upstream ? "fetched" : "mocked";
				break;
		}
	} catch (error) {
		trace.outcome = "failed";
		trace.error = typeof error === "string" ? error : "DELIVERY_FAILED";
		await route.abort("failed").catch(() => {});
	} finally {
		rule.finish(trace.outcome, requestId, trace.error);
	}
}
