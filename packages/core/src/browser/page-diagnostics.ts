import { randomUUID } from "node:crypto";
import { t } from "@boathook/i18n";
import { RingBuffer } from "@boathook/plugin-sdk/utilities";
import type { CDPSession, Page, Request, Response } from "playwright";
import type { PageActivity } from "./activity.ts";
import {
	type ContentMode,
	type Header,
	MAX_BODY,
	readResponseBody,
	responseContent,
} from "./response-content.ts";

const HISTORY_LIMIT = 500;
const MAX_URL = 2048;
export type NetworkRequest = {
	id: string;
	url: string;
	method: string;
	resourceType: string;
	timestamp: number;
	state: "pending" | "complete" | "failed";
	status?: number;
	failure?: string;
};
export type RequestDetail = NetworkRequest & {
	requestHeaders: Header[];
	responseHeaders: Header[];
	durationMs?: number;
};
type RecordedRequest = {
	detail: RequestDetail;
	requestBody?: Buffer;
	response?: Response;
};

function visibleUrl(value: string) {
	const url = URL.parse(value);
	if (!url || !["http:", "https:"].includes(url.protocol)) return "(other)";
	url.username = "";
	url.password = "";
	url.hash = "";
	const keys = [...new Set(url.searchParams.keys())].slice(0, 32);
	url.search = "";
	for (const key of keys)
		url.searchParams.append(key.slice(0, 128), "[redacted]");
	return url.href.slice(0, MAX_URL);
}

function headerEntries(headers: Record<string, string>): Header[] {
	return Object.entries(headers).map(([name, value]) => ({ name, value }));
}

export class PageDiagnostics {
	private readonly prefix = randomUUID();
	private sequence = 0;
	private readonly records = new Map<string, RecordedRequest>();
	private readonly ids = new WeakMap<Request, string>();
	private readonly errors = new RingBuffer<{
		message: string;
		timestamp: number;
	}>(100);
	private detach?: () => void;

	activity?: PageActivity;

	attach(page: Page, client: CDPSession, useRuntime: boolean) {
		const onRequest = (request: Request) => {
			this.activity?.start(request);
			const id = `${this.prefix}-${++this.sequence}`;
			const detail: RequestDetail = {
				id,
				url: visibleUrl(request.url()),
				method: request.method(),
				resourceType: request.resourceType(),
				timestamp: Date.now(),
				state: "pending",
				requestHeaders: headerEntries(request.headers()),
				responseHeaders: [],
			};
			const body = request.postDataBuffer();
			this.ids.set(request, id);
			this.records.set(id, {
				detail,
				requestBody: body && body.length <= MAX_BODY ? body : undefined,
			});
			if (this.records.size > HISTORY_LIMIT) {
				const first = this.records.keys().next();
				if (!first.done) this.records.delete(first.value);
			}
		};
		const onResponse = (response: Response) => {
			const request = response.request();
			const status = response.status();
			if (status >= 400) this.activity?.failure(request, status);
			const record = this.find(request);
			if (record) {
				const headers = headerEntries(response.headers());
				Object.assign(record.detail, { status, responseHeaders: headers });
				if (responseContent(headers, "all")) record.response = response;
			}
		};
		const finish = (request: Request, failed: boolean) => {
			this.activity?.finish(request, failed);
			const networkError = request.failure()?.errorText;
			const failure = failed
				? (networkError?.match(/^net::ERR_[A-Z0-9_]+$/)?.[0] ??
					t("browser.pageDiagnostics.requestFailed"))
				: undefined;
			const record = this.find(request);
			if (record)
				Object.assign(record.detail, {
					state: failed ? "failed" : "complete",
					failure,
					durationMs: Date.now() - record.detail.timestamp,
				});
		};
		const onFinished = (request: Request) => finish(request, false);
		const onFailed = (request: Request) => finish(request, true);
		const onError = (message: string) => {
			const first =
				message.split(String.fromCharCode(10), 1)[0]?.slice(0, 500) ?? "Error";
			this.activity?.error(first);
			this.errors.push({ message: first, timestamp: Date.now() });
		};
		const onPageError = (error: Error) => onError(String(error));
		const onException = ({
			exceptionDetails,
		}: {
			exceptionDetails: { text: string; exception?: { description?: string } };
		}) =>
			onError(exceptionDetails.exception?.description ?? exceptionDetails.text);
		page.on("request", onRequest);
		page.on("response", onResponse);
		page.on("requestfinished", onFinished);
		page.on("requestfailed", onFailed);
		if (useRuntime) client.on("Runtime.exceptionThrown", onException);
		else page.on("pageerror", onPageError);
		this.detach = () => {
			page.off("request", onRequest);
			page.off("response", onResponse);
			page.off("requestfinished", onFinished);
			page.off("requestfailed", onFailed);
			if (useRuntime) client.off("Runtime.exceptionThrown", onException);
			else page.off("pageerror", onPageError);
		};
	}

	private find(request: Request) {
		return this.records.get(this.ids.get(request) ?? "");
	}

	list(): NetworkRequest[] {
		return Array.from(
			this.records.values(),
			({
				detail: {
					id,
					method,
					url,
					resourceType,
					timestamp,
					state,
					status,
					failure,
				},
			}) => ({
				id,
				method,
				url,
				resourceType,
				timestamp,
				state,
				status,
				failure,
			}),
		);
	}

	detail(id: string) {
		return this.records.get(id)?.detail;
	}

	readRequestBody(id: string) {
		return this.records.get(id)?.requestBody?.toString("utf8");
	}

	async readBody(entry: RequestDetail, mode: ContentMode) {
		if (entry.state !== "complete") return;
		const content = responseContent(entry.responseHeaders, mode);
		const response = this.records.get(entry.id)?.response;
		if (response && content) return readResponseBody(response, content);
	}

	wasRecorded(id: string) {
		if (!id.startsWith(`${this.prefix}-`)) return false;
		const suffix = id.slice(this.prefix.length + 1);
		return /^[1-9][0-9]*$/.test(suffix) && Number(suffix) <= this.sequence;
	}

	pageErrors(clear = false) {
		return clear ? this.errors.drain() : this.errors.peek();
	}

	clearRequests() {
		this.records.clear();
	}

	clear() {
		this.clearRequests();
		this.errors.clear();
	}

	close() {
		this.detach?.();
		this.detach = undefined;
		this.activity?.dispose();
		this.clear();
	}
}
